"""Assignment write actions — port of the old Node dev-shim's 4 endpoints
(apps/local-api/agents/assignmentAgent.js + assignmentAgentGraph.js) onto
FastAPI-over-Supabase. Called by apps/web/src/lib/assignments.ts, which sends
a Bearer token — tenant_id is resolved server-side from the verified token
(app/auth.py::get_current_user), never trusted from the client and never
defaulted to a demo tenant on failure.
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from uuid import uuid4

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel

from app.auth import AuthContext, get_current_user
from app.config import SUPABASE_URL
from app.supabase_client import rls_headers
from agents.assignment.agent import AssignmentAgent
from agents.assignment.database import Database

logger = logging.getLogger(__name__)
router = APIRouter()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class AssignLeadRequest(BaseModel):
    lead_id: str
    score: str


class CompleteLeadRequest(BaseModel):
    lead_id: str
    executive_id: str


class DeactivateExecutiveRequest(BaseModel):
    executive_id: str


@router.post("/assign-lead")
async def assign_lead(req: AssignLeadRequest, auth: AuthContext = Depends(get_current_user)):
    agent = AssignmentAgent(Database(token=auth.token))
    try:
        return await agent.assign_lead_with_graph(auth.tenant_id, {"lead_id": req.lead_id, "score": req.score})
    except Exception as err:  # noqa: BLE001
        logger.exception("[assign-lead] failed")
        return {"success": False, "message": f"Assignment failed: {err}"}


@router.post("/complete-lead")
async def complete_lead(req: CompleteLeadRequest, auth: AuthContext = Depends(get_current_user)):
    headers = rls_headers(auth.token)
    async with httpx.AsyncClient(base_url=SUPABASE_URL, timeout=15) as c:
        try:
            await c.post(
                "/rest/v1/lead_completions",
                headers={**headers, "Prefer": "return=minimal"},
                json={
                    "completion_id": str(uuid4()),
                    "tenant_id": auth.tenant_id,
                    "lead_id": req.lead_id,
                    "executive_id": req.executive_id,
                    "completed_at": _now(),
                },
            )

            cur = await c.get(
                "/rest/v1/sales_executives",
                headers=headers,
                params={"id": f"eq.{req.executive_id}", "select": "name,current_lead_count"},
            )
            cur.raise_for_status()
            rows = cur.json()
            exec_row = rows[0] if rows else {"name": "Unknown", "current_lead_count": 0}

            await c.patch(
                "/rest/v1/sales_executives",
                headers={**headers, "Prefer": "return=minimal"},
                params={"id": f"eq.{req.executive_id}"},
                json={"current_lead_count": max(0, exec_row["current_lead_count"] - 1)},
            )

            await c.post(
                "/rest/v1/assignment_notifications",
                headers={**headers, "Prefer": "return=minimal"},
                json={
                    "notification_id": str(uuid4()),
                    "tenant_id": auth.tenant_id,
                    "lead_id": req.lead_id,
                    "executive_id": req.executive_id,
                    "event_type": "lead_completed",
                    "message": f"{exec_row['name']} completed lead {req.lead_id}",
                    "is_read": False,
                    "created_at": _now(),
                },
            )
            return {"success": True, "message": "Lead completed. Executive load updated."}
        except Exception as err:  # noqa: BLE001
            logger.exception("[complete-lead] failed")
            return {"success": False, "message": f"Completion failed: {err}"}


@router.post("/deactivate-executive")
async def deactivate_executive(req: DeactivateExecutiveRequest, auth: AuthContext = Depends(get_current_user)):
    headers = rls_headers(auth.token)
    async with httpx.AsyncClient(base_url=SUPABASE_URL, timeout=15) as c:
        try:
            await c.patch(
                "/rest/v1/sales_executives",
                headers={**headers, "Prefer": "return=minimal"},
                params={"id": f"eq.{req.executive_id}"},
                json={"status": "inactive"},
            )

            name_r = await c.get(
                "/rest/v1/sales_executives",
                headers=headers,
                params={"id": f"eq.{req.executive_id}", "select": "name"},
            )
            name_r.raise_for_status()
            name_rows = name_r.json()
            exec_name = name_rows[0]["name"] if name_rows else "Unknown"

            assigned_r = await c.get(
                "/rest/v1/lead_assignments",
                headers=headers,
                params={
                    "tenant_id": f"eq.{auth.tenant_id}",
                    "executive_id": f"eq.{req.executive_id}",
                    "select": "lead_id,score",
                },
            )
            assigned_r.raise_for_status()
            completed_r = await c.get(
                "/rest/v1/lead_completions",
                headers=headers,
                params={"tenant_id": f"eq.{auth.tenant_id}", "select": "lead_id"},
            )
            completed_r.raise_for_status()
            completed_ids = {row["lead_id"] for row in completed_r.json()}
            unfinished = [row for row in assigned_r.json() if row["lead_id"] not in completed_ids]

            await c.patch(
                "/rest/v1/sales_executives",
                headers={**headers, "Prefer": "return=minimal"},
                params={"id": f"eq.{req.executive_id}"},
                json={"current_lead_count": 0},
            )

            agent = AssignmentAgent(Database(token=auth.token))
            reassigned_leads = [
                await agent.assign_lead_with_graph(auth.tenant_id, {"lead_id": ul["lead_id"], "score": ul["score"]})
                for ul in unfinished
            ]

            # assignment_notifications.lead_id is NOT NULL — this event is
            # per-executive, not per-lead, so best-effort attach it to one of
            # the reassigned leads (or skip if there were none) rather than
            # failing the whole deactivation over a notification row.
            if unfinished:
                try:
                    await c.post(
                        "/rest/v1/assignment_notifications",
                        headers={**headers, "Prefer": "return=minimal"},
                        json={
                            "notification_id": str(uuid4()),
                            "tenant_id": auth.tenant_id,
                            "lead_id": unfinished[0]["lead_id"],
                            "executive_id": req.executive_id,
                            "event_type": "executive_deactivated",
                            "message": f"{exec_name} deactivated; {len(unfinished)} lead(s) reassigned",
                            "is_read": False,
                            "created_at": _now(),
                        },
                    )
                except Exception:  # noqa: BLE001
                    logger.warning("[deactivate-executive] notification insert failed")
            return {"success": True, "message": "Executive deactivated", "reassigned_leads": reassigned_leads}
        except Exception as err:  # noqa: BLE001
            logger.exception("[deactivate-executive] failed")
            return {"success": False, "message": f"Deactivation failed: {err}"}


@router.post("/notifications/{notification_id}/read")
async def mark_notification_read(notification_id: str, auth: AuthContext = Depends(get_current_user)):
    async with httpx.AsyncClient(base_url=SUPABASE_URL, timeout=15) as c:
        try:
            r = await c.patch(
                "/rest/v1/notifications",
                headers={**rls_headers(auth.token), "Prefer": "return=minimal"},
                # tenant_id filter is defense in depth on top of RLS — a
                # cross-tenant id can't be matched even if RLS were misconfigured.
                params={"id": f"eq.{notification_id}", "tenant_id": f"eq.{auth.tenant_id}"},
                json={"status": "read"},
            )
            r.raise_for_status()
            return {"success": True}
        except Exception as err:  # noqa: BLE001
            logger.exception("[notifications/read] failed")
            return {"success": False}

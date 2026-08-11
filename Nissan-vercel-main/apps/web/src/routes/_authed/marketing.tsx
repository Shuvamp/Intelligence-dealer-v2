import { createFileRoute, Outlet } from '@tanstack/react-router'
import { VoiceAssistantWidget } from '#/components/marketing/VoiceAssistantWidget'

// Pathless layout for every /marketing/* route (dashboard, content-studio,
// campaign-planner, etc. — see marketing.index.tsx for the exact-/marketing
// redirect). Mounts the floating voice-assistant widget once here instead of
// repeating it on every marketing page.
export const Route = createFileRoute('/_authed/marketing')({
  component: MarketingLayout,
})

function MarketingLayout() {
  return (
    <>
      <Outlet />
      <VoiceAssistantWidget />
    </>
  )
}

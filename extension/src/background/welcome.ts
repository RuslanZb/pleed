/** The onboarding page opens once, when the extension is installed: not on updates or browser updates. */

export const ONBOARDING_PAGE = "onboarding.html";

export function openOnboardingOnInstall(details: { reason: string }, open: (path: string) => void): void {
  if (details.reason === "install") open(ONBOARDING_PAGE);
}

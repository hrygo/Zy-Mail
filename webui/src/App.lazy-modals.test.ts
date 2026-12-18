import { expect, test, vi } from "vitest";

const evaluateModal = vi.hoisted(() => vi.fn());

vi.mock("./components/SoftwareUpdateModal", async (importOriginal) => {
  evaluateModal("software update");
  return importOriginal();
});

vi.mock("./components/OnboardingModal", async (importOriginal) => {
  evaluateModal("onboarding");
  return importOriginal();
});

test("imports the workbench without evaluating its closed update and onboarding modals", async () => {
  await import("./App");
  expect(evaluateModal).not.toHaveBeenCalled();
});

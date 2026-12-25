import type { SettingsState } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { ProviderSettingsSchema, ResumeSettingsSchema } from "../../shared/settings";
import { createSettingsEdits, type ProviderEdits, type ResumeEdits } from "./settings-edits";

type Providers = SettingsState<typeof ProviderSettingsSchema>;
type Resume = SettingsState<typeof ResumeSettingsSchema>;

function effectsFor(toast: ReturnType<typeof useToast>) {
  return {
    success: (message: string) => toast.show(message, { variant: "success" }),
    error: (message: string) => toast.error(message),
    warn: (message: string) => console.warn(message),
  };
}

export function useProviderEdits(settings: Providers): ProviderEdits {
  const [doc] = useState(() => createSettingsEdits("providers"));
  const toast = useToast();
  useSyncExternalStore(doc.subscribe, doc.snapshot, doc.snapshot);
  const bound = doc.bind(settings, effectsFor(toast));
  useEffect(() => {
    // Runs after every commit, so a save error that arrives a render later is announced.
    bound.afterCommit();
  });
  return bound.edits;
}

export function useResumeEdits(settings: Resume): ResumeEdits {
  const [doc] = useState(() => createSettingsEdits("resume"));
  const toast = useToast();
  useSyncExternalStore(doc.subscribe, doc.snapshot, doc.snapshot);
  const bound = doc.bind(settings, effectsFor(toast));
  useEffect(() => {
    bound.afterCommit();
  });
  return bound.edits;
}

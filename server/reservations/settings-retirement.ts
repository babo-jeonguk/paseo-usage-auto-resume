import { backgroundOff, canceled, providerOff } from "./decisions";
import { isProviderOn, type ProviderSettings } from "../../shared/settings";
import { isConnectionClosed } from "../paseo/connection";
import type { AgentRead, Paseo } from "../paseo/paseo";
import type { ResumeJob } from "./reservation-row";
import type { StoredReservations } from "./stored-reservations";
import { isSubagent } from "../paseo/subagent";

export function createSettingsRetirement(deps: {
  rows: Pick<StoredReservations, "list" | "retire">;
  readSettings: () => Promise<ProviderSettings | null>;
  overloadRetry: () => Promise<boolean | null>;
  /** The connection there is by now; the sweep asks for it again before each agent. */
  currentPaseo: () => Paseo | null;
}): { reconcileProviders(): Promise<void>; reconcileOverload(): Promise<void>; afterPlan(written: ResumeJob): Promise<void> } {
  const { rows, readSettings, overloadRetry, currentPaseo } = deps;

  function log(message: string): void {
    console.log(`[usage-auto-resume] ${message}`);
  }

  // One reservation when an id is given; without one, whatever the agent has when the write happens.
  const only = (id?: string) => (id === undefined ? {} : { id });

  function retireProvider(job: ResumeJob, settings: ProviderSettings, id?: string): Promise<boolean> {
    return rows.retire(job.agentId, { kind: "providerOff", settings, ...only(id) }, providerOff(job.provider));
  }

  function retireBackground(job: ResumeJob, settings?: ProviderSettings): Promise<boolean> {
    return rows.retire(job.agentId, { kind: "backgroundOff", id: job.id, ...(settings && { settings }) }, backgroundOff());
  }

  function retireOverload(job: ResumeJob, id?: string): Promise<boolean> {
    return rows.retire(job.agentId, { kind: "overloadOff", ...only(id) }, canceled("overload_off", "overload retry turned off"));
  }

  /**
   * Turning a provider off also retires the reservations it already has: it concerns the agent,
   * so whatever pending reservation is stored when the write happens goes, moved or not. That
   * pass reads no agent, so a disconnect or refresh failure cannot keep a disabled provider's
   * rows alive. The background switch retires a row only after the live agent confirms it is not
   * a subagent, and re-reads the switch before the write: a live subagent, an agent that cannot
   * be read, or an unattached API is left for delivery to cancel with the right reason.
   */
  async function reconcileProviders(): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    const jobs = await rows.list();
    // Pass 1: disabled providers, with no agent lookups, so nothing about an agent can block it.
    for (const job of jobs) {
      if (job.state !== "pending" || isProviderOn(job.provider, settings)) continue;
      // The row stored when the write happens decides, so a reservation turned on again meanwhile stays.
      await retireProvider(job, settings);
    }
    // Pass 2: the background switch, only once an agent can be read and it is off.
    if (settings.resumeBackground || !currentPaseo()) return;
    for (const job of jobs) {
      if (job.state !== "pending" || !isProviderOn(job.provider, settings) || job.background !== true) continue;
      const paseo = currentPaseo();
      if (!paseo) return;
      let read: AgentRead;
      try {
        read = await paseo.agent(job.agentId);
      } catch (error) {
        // The rest of this pass can read nothing either; leaving the row is safer than guessing.
        if (isConnectionClosed(error)) return log("provider reconciliation stopped: the daemon connection closed");
        throw error;
      }
      // A live subagent is delivery's to cancel, and an unreadable one says nothing about it.
      if (read.kind === "unreadable" || (read.agent && isSubagent(read.agent))) continue;
      // The switch may have been turned back on while the agent was read, and a row may have been
      // replaced meanwhile: only the reservation checked above is retired.
      const latest = await readSettings();
      if (!latest || latest.resumeBackground) return;
      await retireBackground(job, latest);
    }
  }

  /** Labs off retires pending capacity retries; enabling never restores them, and unreadable settings keep them. */
  async function reconcileOverload(): Promise<void> {
    if ((await overloadRetry()) !== false) return;
    for (const job of await rows.list()) {
      if (job.kind !== "overload" || job.state !== "pending") continue;
      await retireOverload(job);
    }
  }

  /**
   * The switches were read before the write, and turning one off sweeps only the reservations
   * stored when it runs. Reading them again after the write closes that gap for both switches: a
   * sweep that ran first is seen here as the switch being off, and one that runs later finds the
   * row. The row stored now decides, as in the sweeps, so one planned again or a switch turned
   * back on meanwhile is left alone. Unreadable settings retire nothing.
   */
  async function afterPlan(written: ResumeJob): Promise<void> {
    const settings = await readSettings();
    if (settings && !isProviderOn(written.provider, settings) && await retireProvider(written, settings, written.id)) return;
    if (settings && !settings.resumeBackground && await retireBackground(written)) return;
    if ((await overloadRetry()) === false) await retireOverload(written, written.id);
  }

  return { reconcileProviders, reconcileOverload, afterPlan };
}

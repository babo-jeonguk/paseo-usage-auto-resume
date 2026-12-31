import { backgroundOff, canceled, providerOff } from "./decisions";
import { isProviderOn, providerChoice, type ProviderSettings } from "../../shared/settings";
import { isConnectionClosed } from "../paseo/connection";
import type { AgentRead, Paseo } from "../paseo/paseo";
import type { AtWrite } from "../session/session-freshness";
import type { ResumeJob } from "./reservation-row";
import type { StoredReservations } from "./stored-reservations";
import { underChoice } from "./reservation";
import { isSubagent } from "../paseo/subagent";

export function createSettingsRetirement(deps: {
  rows: Pick<StoredReservations, "list" | "retire" | "follow">;
  /** `current` tells whether the settings are still the ones read. */
  readSettings: () => Promise<{ settings: ProviderSettings | null; current: AtWrite }>;
  overloadRetry: () => Promise<boolean | null>;
  currentPaseo: () => Paseo | null;
}): {
  reconcileProviders(): Promise<void>;
  reconcileOverload(): Promise<void>;
  afterPlan(written: ResumeJob, created?: boolean): Promise<void>;
} {
  const { rows, readSettings, overloadRetry, currentPaseo } = deps;

  function log(message: string): void {
    console.log(`[usage-auto-resume] ${message}`);
  }

  const only = (id?: string) => (id === undefined ? {} : { id });

  function retireProvider(
    job: ResumeJob,
    settings: ProviderSettings,
    current: AtWrite,
    id?: string,
  ): Promise<boolean> {
    return rows.retire(
      job.agentId,
      { kind: "providerOff", settings, ...only(id) },
      providerOff(job.provider),
      current,
    );
  }

  function retireBackground(
    job: ResumeJob,
    current: AtWrite,
    settings?: ProviderSettings,
  ): Promise<boolean> {
    return rows.retire(
      job.agentId,
      { kind: "backgroundOff", id: job.id, ...(settings && { settings }) },
      backgroundOff(),
      current,
    );
  }

  function retireOverload(job: ResumeJob, id?: string): Promise<boolean> {
    return rows.retire(
      job.agentId,
      { kind: "overloadOff", ...only(id) },
      canceled("overload_off", "overload retry turned off"),
    );
  }

  /**
   * Pending reservations of a provider that is turned off must go without reading the agent, so that a closed
   * connection or a failed read cannot keep them. For background agents the agent has to be read: a subagent is left to
   * the due-time check, which gives the right reason, and an unreadable agent shows nothing.
   */
  async function reconcileProviders(): Promise<void> {
    const { settings, current } = await readSettings();
    if (!settings) return;
    const jobs = await rows.list();
    for (const job of jobs) {
      if (job.state !== "pending") continue;
      if (!isProviderOn(job.provider, settings)) await retireProvider(job, settings, current);
      else if (underChoice(job, providerChoice(job.provider, settings)))
        await rows.follow(job.agentId, job.id, settings, current);
    }
    if (settings.resumeBackground || !currentPaseo()) return;
    for (const job of jobs) {
      if (
        job.state !== "pending" ||
        !isProviderOn(job.provider, settings) ||
        job.background !== true
      )
        continue;
      const paseo = currentPaseo();
      if (!paseo) return;
      let read: AgentRead;
      try {
        read = await paseo.agent(job.agentId);
      } catch (error) {
        // A closed connection says nothing about the agent, so its reservation must stay. The agents after it could not
        // be read either.
        if (isConnectionClosed(error))
          return log("provider reconciliation stopped: the daemon connection closed");
        throw error;
      }
      if (read.kind === "unreadable" || (read.agent && isSubagent(read.agent))) continue;
      // The settings must be read again, because the user may have turned background resumption back on while the agent
      // was read. Only the reservation that was checked may be removed, since another one may have replaced it.
      const { settings: latest, current: latestCurrent } = await readSettings();
      if (!latest || latest.resumeBackground) return;
      await retireBackground(job, latestCurrent, latest);
    }
  }

  async function reconcileOverload(): Promise<void> {
    if ((await overloadRetry()) !== false) return;
    for (const job of await rows.list()) {
      if (job.kind !== "overload" || job.state !== "pending") continue;
      await retireOverload(job);
    }
  }

  /**
   * The switches must be read again after the write. The plan read them before it, and turning a switch off only
   * removes the reservations stored at that moment, so a reservation written just afterwards would stay. The pass
   * repeats because a change during it makes the settings it read stale.
   */
  async function afterPlan(written: ResumeJob, created?: boolean): Promise<void> {
    for (;;) {
      const { settings, current } = await readSettings();
      if (
        settings &&
        !isProviderOn(written.provider, settings) &&
        (await retireProvider(written, settings, current, written.id))
      )
        return;
      if (settings && !settings.resumeBackground && (await retireBackground(written, current)))
        return;
      if (settings) await rows.follow(written.agentId, written.id, settings, current, created);
      if (current()) break;
    }
    if ((await overloadRetry()) === false) await retireOverload(written, written.id);
  }

  return { reconcileProviders, reconcileOverload, afterPlan };
}

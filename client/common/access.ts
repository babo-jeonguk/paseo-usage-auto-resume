import { accessDenied } from "../../shared/access";

export const NO_ACCESS = "You don’t have access to these controls.";
export const READ_ONLY = "You can view reservations. Changing them needs write access.";

export type Denied = Readonly<{ denied: true }>;

export const isDenied = (answer: object | undefined): answer is Denied =>
  answer !== undefined && "denied" in answer;

export function granted<T extends object>(answer: T | Denied | undefined): T | undefined {
  return answer === undefined || isDenied(answer) ? undefined : answer;
}

/** A refusal as the read's own answer, so that it takes the place of what was read before. */
export async function readOrDenied<T extends object>(read: () => Promise<T>): Promise<T | Denied> {
  try {
    return await read();
  } catch (error) {
    if (accessDenied(error)) return { denied: true };
    throw error;
  }
}

export const NO_ACCESS = "You don’t have access to these controls.";

export type Denied = Readonly<{ denied: true }>;

export const isDenied = (_answer: object | undefined): _answer is Denied => {
  throw new Error("not implemented");
};

/** A refusal as the read's own answer, so that it takes the place of what was read before. */
export async function readOrDenied<T extends object>(_read: () => Promise<T>): Promise<T | Denied> {
  throw new Error("not implemented");
}

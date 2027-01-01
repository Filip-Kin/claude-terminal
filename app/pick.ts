// A pick in the composer's menus that the server may refuse: nothing is changed then, and one line says why.
type Plan = { id: string; label: string; login?: boolean };

// `flow`: plans are signed in to here, so one without a login has to be signed in to before it can run.
export const needsSignIn = (plan: Plan | undefined, flow: boolean): boolean => flow && plan?.login === false;

// A sign-in that renewed a plan keeps its name: no name step. `prev` is the list from before it.
export const renewedSignin = (prev: { id: string }[], d: { added: string; renewed?: boolean }): boolean => d.renewed === true || prev.some((p) => p.id === d.added);

export async function choosePlan<D extends { plans?: unknown; error?: string }>(plan: Plan, flow: boolean, post: () => Promise<D>, on: { done: (d: D) => void; refused: (line: string) => void; signIn: () => void }): Promise<void> {
  const refused = (why: string) => { const line = needsSignIn(plan, flow) ? `${plan.label}: sign-in needed` : why; console.error("[plan] pick refused:", plan.id, why); on.refused(line); };
  if (needsSignIn(plan, flow)) { refused("no login"); on.signIn(); return; }
  try {
    const d = await post();
    if (d?.plans) on.done(d); else refused(d?.error || "Plan not changed");
  } catch (e) {
    console.error("[plan]", e);
    refused("Plan not changed: server not reached");
  }
}

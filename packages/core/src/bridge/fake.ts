import { assertGrant, RemoteTimeoutError, type IssueData, type PullRequest, type PushGrant, type RemoteBridge, type WorkflowRun } from "./remote.ts";

export type FaultMode = "NONE" | "LOSE_RESPONSE" | "TIMEOUT_BEFORE_ACTING";
/** Deterministic in-memory GitHub/CI double with fault injection and exact effect counters. */
export class FakeRemote implements RemoteBridge {
  prs: PullRequest[] = [];
  runs: WorkflowRun[] = [];
  branches = new Map<string, string>();
  issues = new Map<string, IssueData>();
  counts = { prCreates: 0, dispatches: 0, pushes: 0, issueReads: 0 };
  faults: { createPr: FaultMode; dispatch: FaultMode; push: FaultMode } = { createPr: "NONE", dispatch: "NONE", push: "NONE" };
  /** When false the double offers no way to discover a dispatched run by operation key. */
  runsListable = true;
  private nextNumber = 1;
  private nextRun = 100;
  clock = 1_000;

  async importIssue(repo: string, number: number): Promise<IssueData> { this.counts.issueReads++; const i = this.issues.get(`${repo}#${number}`); if (!i) throw new Error("issue not found"); return i; }
  async pushBranch(a: { repo: string; branch: string; sha: string; grant: PushGrant }): Promise<{ remoteSha: string }> {
    assertGrant(a.grant, a);
    if (this.faults.push === "TIMEOUT_BEFORE_ACTING") throw new RemoteTimeoutError("push timed out");
    this.counts.pushes++; this.branches.set(`${a.repo}:${a.branch}`, a.sha);
    if (this.faults.push === "LOSE_RESPONSE") throw new RemoteTimeoutError("response lost after push");
    return { remoteSha: a.sha };
  }
  async findPr(a: { repo: string; base: string; head: string }): Promise<PullRequest | null> {
    return this.prs.find((p) => p.repo === a.repo && p.base === a.base && p.head === a.head) ?? null;
  }
  async createDraftPr(a: { repo: string; base: string; head: string; sha: string; title: string; body: string; opKey: string }): Promise<PullRequest> {
    if (this.faults.createPr === "TIMEOUT_BEFORE_ACTING") throw new RemoteTimeoutError("create timed out");
    this.counts.prCreates++;
    const pr: PullRequest = { number: this.nextNumber++, url: `https://github.invalid/${a.repo}/pull/${this.nextNumber - 1}`, repo: a.repo, base: a.base, head: a.head, headSha: a.sha, draft: true, title: a.title };
    this.prs.push(pr);
    if (this.faults.createPr === "LOSE_RESPONSE") throw new RemoteTimeoutError("draft created but the response was lost");
    return pr;
  }
  async dispatchWorkflow(a: { repo: string; workflow: string; ref: string; sha: string; opKey: string }): Promise<void> {
    if (this.faults.dispatch === "TIMEOUT_BEFORE_ACTING") throw new RemoteTimeoutError("dispatch timed out");
    this.counts.dispatches++;
    this.runs.push({ id: String(this.nextRun++), sha: a.sha, opKey: a.opKey, status: "queued", conclusion: null, createdMs: this.clock++ });
    if (this.faults.dispatch === "LOSE_RESPONSE") throw new RemoteTimeoutError("dispatch accepted but the response was lost");
  }
  async listRuns(): Promise<WorkflowRun[]> {
    if (!this.runsListable) throw new Error("run listing unavailable");
    return [...this.runs];
  }
  /** Test helpers to move a run along, and to inject an OLD successful run that arrives late. */
  complete(id: string, conclusion: "success" | "failure"): void { const r = this.runs.find((x) => x.id === id); if (r) { r.status = "completed"; r.conclusion = conclusion; } }
  injectRun(r: Omit<WorkflowRun, "id" | "createdMs"> & { id?: string }): WorkflowRun { const run: WorkflowRun = { id: r.id ?? String(this.nextRun++), createdMs: this.clock++, ...r }; this.runs.push(run); return run; }
}

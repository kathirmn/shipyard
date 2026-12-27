import { baseEnv } from "../workspace/env.ts";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface PullRequest { number: number; url: string; repo: string; base: string; head: string; headSha: string; draft: boolean; title: string }
export interface WorkflowRun { id: string; sha: string; opKey: string | null; status: "queued" | "in_progress" | "completed"; conclusion: "success" | "failure" | null; createdMs: number }
export interface IssueData { number: number; title: string; body: string; url: string; updatedAt: string }
export interface PushGrant { ticketId: string; sha: string; remote: string; branch: string; approvedGateId: string }

/** A transport timeout / dropped response: the remote MAY or may not have acted. */
export class RemoteTimeoutError extends Error {}

export interface RemoteBridge {
  importIssue(repo: string, number: number): Promise<IssueData>;
  pushBranch(a: { repo: string; branch: string; sha: string; grant: PushGrant }): Promise<{ remoteSha: string }>;
  findPr(a: { repo: string; base: string; head: string }): Promise<PullRequest | null>;
  createDraftPr(a: { repo: string; base: string; head: string; sha: string; title: string; body: string; opKey: string }): Promise<PullRequest>;
  dispatchWorkflow(a: { repo: string; workflow: string; ref: string; sha: string; opKey: string }): Promise<void>;
  listRuns(a: { repo: string; workflow: string }): Promise<WorkflowRun[]>;
}

const REPO_RX = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
const REF_RX = /^[A-Za-z0-9._\/-]{1,200}$/;
export function assertRepo(r: string): void { if (!REPO_RX.test(r)) throw new Error(`invalid repo slug: ${r}`); }
export function assertRef(r: string): void { if (!REF_RX.test(r) || r.includes("..") || r.startsWith("-")) throw new Error(`invalid ref: ${r}`); }

/** Branch pushes need an EXPLICIT grant bound to the exact ticket, sha, remote and branch. */
export function assertGrant(g: PushGrant, a: { sha: string; branch: string }): void {
  if (g.sha !== a.sha || g.branch !== a.branch || !g.approvedGateId) throw new Error("push grant does not match the reviewed sha/branch");
}

export type Exec = (argv: string[], opts?: { cwd?: string }) => { code: number; stdout: string; stderr: string };
export const realExec: Exec = (argv, opts) => {
  const [cmd, ...args] = argv;
  const r = spawnSync(cmd as string, args, { encoding: "utf8", shell: false, timeout: 60_000, ...(opts?.cwd ? { cwd: opts.cwd } : {}), env: baseEnv({ GIT_TERMINAL_PROMPT: "0" }) });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new RemoteTimeoutError("command timed out");
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

/** `gh` CLI adapter. Only explicit argv arrays; PR bodies go through a sanitized file; never invoked by tests against the network. */
export class GhCliBridge implements RemoteBridge {
  private readonly exec: Exec;
  private readonly gitCwd: string;
  constructor(o: { exec?: Exec; gitCwd?: string } = {}) { this.exec = o.exec ?? realExec; this.gitCwd = o.gitCwd ?? process.cwd(); }
  async importIssue(repo: string, number: number): Promise<IssueData> {
    assertRepo(repo);
    const r = this.exec(["gh", "issue", "view", String(Math.trunc(number)), "--repo", repo, "--json", "number,title,body,url,updatedAt"]);
    if (r.code !== 0) throw new Error(`gh issue view failed: ${r.stderr.slice(0, 200)}`);
    return JSON.parse(r.stdout) as IssueData;
  }
  async pushBranch(a: { repo: string; branch: string; sha: string; grant: PushGrant }): Promise<{ remoteSha: string }> {
    assertRepo(a.repo); assertRef(a.branch); assertGrant(a.grant, a);
    const r = this.exec(["git", "push", "--no-verify", `https://github.com/${a.repo}.git`, `${a.sha}:refs/heads/${a.branch}`], { cwd: this.gitCwd });
    if (r.code !== 0) throw new Error(`git push failed: ${r.stderr.slice(0, 200)}`);
    return { remoteSha: a.sha };
  }
  async findPr(a: { repo: string; base: string; head: string }): Promise<PullRequest | null> {
    assertRepo(a.repo); assertRef(a.base); assertRef(a.head);
    const r = this.exec(["gh", "pr", "list", "--repo", a.repo, "--base", a.base, "--head", a.head, "--state", "all", "--json", "number,url,headRefOid,isDraft,title,baseRefName,headRefName"]);
    if (r.code !== 0) throw new Error(`gh pr list failed: ${r.stderr.slice(0, 200)}`);
    const list = JSON.parse(r.stdout) as Array<{ number: number; url: string; headRefOid: string; isDraft: boolean; title: string; baseRefName: string; headRefName: string }>;
    const p = list[0];
    return p ? { number: p.number, url: p.url, repo: a.repo, base: p.baseRefName, head: p.headRefName, headSha: p.headRefOid, draft: p.isDraft, title: p.title } : null;
  }
  async createDraftPr(a: { repo: string; base: string; head: string; sha: string; title: string; body: string; opKey: string }): Promise<PullRequest> {
    assertRepo(a.repo); assertRef(a.base); assertRef(a.head);
    const dir = mkdtempSync(join(tmpdir(), "psc-pr-"));
    try {
      const file = join(dir, "body.md");
      writeFileSync(file, `${a.body.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")}\n\n<!-- psc-op:${a.opKey} -->\n`, { mode: 0o600 });
      const r = this.exec(["gh", "pr", "create", "--repo", a.repo, "--draft", "--base", a.base, "--head", a.head, "--title", a.title.slice(0, 200), "--body-file", file]);
      if (r.code !== 0) throw new Error(`gh pr create failed: ${r.stderr.slice(0, 200)}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const p = await this.findPr(a);
    if (!p) throw new RemoteTimeoutError("PR created but not yet visible");
    return p;
  }
  async dispatchWorkflow(a: { repo: string; workflow: string; ref: string; sha: string; opKey: string }): Promise<void> {
    assertRepo(a.repo); assertRef(a.ref);
    const r = this.exec(["gh", "workflow", "run", a.workflow, "--repo", a.repo, "--ref", a.ref, "-f", `psc_op_key=${a.opKey}`, "-f", `psc_sha=${a.sha}`]);
    if (r.code !== 0) throw new Error(`gh workflow run failed: ${r.stderr.slice(0, 200)}`);
  }
  async listRuns(a: { repo: string; workflow: string }): Promise<WorkflowRun[]> {
    assertRepo(a.repo);
    const r = this.exec(["gh", "run", "list", "--repo", a.repo, "--workflow", a.workflow, "--json", "databaseId,headSha,status,conclusion,createdAt,displayTitle", "--limit", "30"]);
    if (r.code !== 0) throw new Error(`gh run list failed: ${r.stderr.slice(0, 200)}`);
    return (JSON.parse(r.stdout) as Array<{ databaseId: number; headSha: string; status: string; conclusion: string | null; createdAt: string; displayTitle: string }>).map((x) => ({
      id: String(x.databaseId), sha: x.headSha, opKey: /psc_op_key=([\w:-]+)/.exec(x.displayTitle)?.[1] ?? null,
      status: x.status === "completed" ? "completed" : x.status === "queued" ? "queued" : "in_progress", conclusion: x.conclusion === "success" ? "success" : x.conclusion ? "failure" : null, createdMs: Date.parse(x.createdAt) }));
  }
}

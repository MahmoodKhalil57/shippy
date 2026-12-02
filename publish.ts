import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const TARGETS = {
  // workflow: a file in the project that becomes the build branch's .github/workflows/pages.yml
  // (GitHub runs a branch's workflows from that branch's own files).
  mock: { script: "mock:build", out: "mock", branch: "mock-build", workflow: ".github/pages-deploy.yml" },
  cf: { script: "cf:build", out: "dist", branch: "cf-build", workflow: undefined },
} as const;
const SIBLINGS: Record<string, string> = {
  "saastemlycrm-design-system": "packages/saastemlycrm-design-system",
  "mock-runner": "runners/mock-runner",
  "cf-runner": "runners/cf-runner",
  "test-runner": "runners/test-runner",
  "tauri-runner": "runners/tauri-runner",
};

const which = process.argv[2];
if (which !== "mock" && which !== "cf") {
  console.error("Usage: vpx ../../publish.ts mock|cf [--no-push]");
  process.exit(2);
}
const push = !process.argv.includes("--no-push");
const { script, out: outName, branch, workflow } = TARGETS[which];
const root = process.cwd();
const PROJECT = (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { name: string }).name;

function git(args: string[], { cwd = root, env = process.env, allowFail = false } = {}): string {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (r.status !== 0) {
    if (allowFail) return "";
    throw new Error(`git ${args.join(" ")} failed:\n${r.stderr}`);
  }
  return r.stdout.trim();
}

function run(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: true });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed in ${cwd}`);
}

const source = git(["rev-parse", "HEAD"]);
const short = source.slice(0, 7);
const tag = `${branch}-${short}`;
if (git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], { allowFail: true })) {
  console.log(`${short} is already built (tag ${tag}).`);
  if (push) {
    git(["push", "origin", `refs/tags/${tag}:refs/tags/${tag}`]);
    // Refused when origin's branch has moved on (e.g. PR previews on top): it already has a build.
    const pushed =
      spawnSync("git", ["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`], { cwd: root }).status === 0;
    console.log(pushed ? `origin has ${branch} and ${tag}.` : `origin has ${tag}; its ${branch} has moved on, left as is.`);
  }
  process.exit(0);
}
if (git(["status", "--porcelain"], { allowFail: true }))
  console.log(`Building ${short} (HEAD) in a worktree: uncommitted changes are not included.`);

const gitDir = git(["rev-parse", "--git-common-dir"]);
const absGitDir = path.resolve(root, gitDir);
const tree = path.join(tmpdir(), `publish-${branch}-${short}`);
const index = path.join(absGitDir, `publish-${branch}.index`);
const superproject = git(["rev-parse", "--show-superproject-working-tree"], { allowFail: true });
if (!superproject) throw new Error("publish.ts runs inside the shippy superproject checkout.");
const PACKAGES: Record<string, string> = {
  ...SIBLINGS,
  [PROJECT]: path.relative(superproject, root).split(path.sep).join("/"),
};
const repos = Object.entries(PACKAGES).map(([name, rel]) => ({
  name,
  repo: path.join(superproject, rel),
  at: path.join(tree, rel),
}));

const isLink = (p: string) => lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
const unlinkModules = (dir: string) => {
  const modules = path.join(dir, "node_modules");
  if (isLink(modules)) return unlinkSync(modules);
  if (!existsSync(modules)) return;
  for (const name of readdirSync(modules)) {
    const p = path.join(modules, name);
    if (isLink(p)) unlinkSync(p);
    else if (name.startsWith("@") && statSync(p).isDirectory())
      for (const child of readdirSync(p)) if (isLink(path.join(p, child))) unlinkSync(path.join(p, child));
  }
};
const CACHES = /^\.(vite|vite-temp|cache|tmp)$/;
const same = (a: string, b: string, file: string) =>
  existsSync(path.join(a, file)) &&
  existsSync(path.join(b, file)) &&
  readFileSync(path.join(a, file)).equals(readFileSync(path.join(b, file)));
const shareModules = (repo: string, dir: string) => {
  run("bun", ["install", "--frozen-lockfile"], repo);
  const live = path.join(repo, "node_modules");
  const modules = path.join(dir, "node_modules");
  mkdirSync(modules);
  for (const name of readdirSync(live)) {
    if (name in PACKAGES || CACHES.test(name)) continue;
    const from = path.join(live, name);
    if (statSync(from).isDirectory()) symlinkSync(from, path.join(modules, name), "junction");
    else copyFileSync(from, path.join(modules, name));
  }
};

const cleanup = () => {
  for (const { at } of repos) unlinkModules(at);
  for (const { repo, at } of repos) {
    git(["worktree", "remove", "--force", at], { cwd: repo, allowFail: true });
    git(["worktree", "prune"], { cwd: repo, allowFail: true });
  }
  rmSync(tree, { recursive: true, force: true });
  rmSync(index, { force: true });
};

let failed = false;
try {
  cleanup();
  for (const { name, repo, at } of repos) {
    if (!existsSync(path.join(repo, "package.json"))) throw new Error(`${name} isn't checked out at ${repo}`);
    git(["worktree", "add", "--detach", at, "HEAD"], { cwd: repo });
  }
  for (const { name: pkg, repo, at: dir } of repos) {
    if (same(repo, dir, "package.json") && same(repo, dir, "bun.lock")) {
      shareModules(repo, dir);
      console.log(`${pkg}: shares the installed node_modules of ${repo}`);
    } else {
      run("bun", ["install"], dir);
      console.log(`${pkg}: package.json or bun.lock differs from HEAD, installed fresh`);
    }
    const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const declared = { ...manifest.dependencies, ...manifest.devDependencies };
    for (const { name: dep, at: target } of repos) {
      if (dep === pkg || !(dep in declared)) continue;
      const at = path.join(dir, "node_modules", dep);
      if (isLink(at)) unlinkSync(at);
      else if (existsSync(at)) rmSync(at, { recursive: true, force: true });
      symlinkSync(target, at, "junction");
    }
  }
  const project = path.join(tree, PACKAGES[PROJECT]);
  for (const f of readdirSync(root).filter((f) => f.startsWith(".env.")))
    copyFileSync(path.join(root, f), path.join(project, f));

  const { scripts = {} } = JSON.parse(readFileSync(path.join(project, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  if (scripts.i18n) run("bun", ["run", "i18n"], project);
  if (existsSync(path.join(project, "node_modules", "test-runner", "cli", "config-types.ts")))
    run("vpx", ["node_modules/test-runner/cli/config-types.ts", "."], project);
  run("bun", ["run", script], project);
  const out = path.join(project, outName);
  if (which === "cf") {
    const worker = readdirSync(out).find((d) => existsSync(path.join(out, d, "wrangler.json")));
    if (!worker) throw new Error("The Cloudflare build has no wrangler.json.");
    const file = path.join(out, worker, "wrangler.json");
    const {
      configPath: _c,
      userConfigPath: _u,
      ...rest
    } = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify(rest));
  }
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = path.join(dir, f);
      return statSync(p).isDirectory() ? files(p) : [p];
    });
  const leaks = files(out).filter((f) => {
    if (!/\.(html|js|mjs|json|css|txt|map)$/.test(f)) return false;
    const text = readFileSync(f, "utf8");
    return /name="openai-api-key"\s+content="[^"]+"/.test(text) || /\bsk-[A-Za-z0-9_-]{20,}/.test(text);
  });
  if (leaks.length)
    throw new Error(
      `Refusing to publish: an OpenAI key is in\n${leaks.map((f) => `  ${path.relative(out, f)}`).join("\n")}`,
    );

  const env = { ...process.env, GIT_INDEX_FILE: index };
  git(["--git-dir", absGitDir, "--work-tree", out, "add", "--all", "--force", "."], { env });
  // Build on origin's branch, not a possibly stale local one: PR previews are pushed to it from
  // elsewhere (a project's .claude/issue-agent/preview.sh), and they live in previews/. Keep them.
  git(["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { allowFail: true });
  const parent =
    git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], { allowFail: true }) ||
    git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true });
  if (parent && git(["ls-tree", parent, "previews"], { allowFail: true }))
    git(["--git-dir", absGitDir, "read-tree", "--prefix=previews/", `${parent}:previews`], { env });
  // The deploy workflow comes fresh from the commit being built, so the project's copy is the truth.
  const workflowFile = workflow && path.join(project, workflow);
  if (workflowFile && existsSync(workflowFile)) {
    const blob = git(["--git-dir", absGitDir, "hash-object", "-w", workflowFile]);
    git(["--git-dir", absGitDir, "update-index", "--add", "--cacheinfo", `100644,${blob},.github/workflows/pages.yml`], {
      env,
    });
  }
  const outTree = git(["--git-dir", absGitDir, "write-tree"], { env });
  const message = `${which} build of ${source}`;
  const commit =
    parent && git(["rev-parse", `${parent}^{tree}`]) === outTree
      ? parent
      : git(["commit-tree", outTree, ...(parent ? ["-p", parent] : []), "-m", message]);
  if (commit !== parent)
    git(["update-ref", "-m", `publish: ${message}`, `refs/heads/${branch}`, commit]);
  git(["tag", tag, commit]);
  console.log(
    commit === parent
      ? `${branch} already held this output: tagged ${commit.slice(0, 7)} as ${tag}.`
      : `Committed ${commit.slice(0, 7)} to ${branch} (${message}), tagged ${tag}.`,
  );

  if (push) {
    git(["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`, `refs/tags/${tag}:refs/tags/${tag}`]);
    console.log(`Pushed ${branch} and ${tag} to origin.`);
  } else console.log(`Not pushed. Push with: git push origin ${branch} ${tag}`);
} catch (e) {
  failed = true;
  console.error(e instanceof Error ? e.message : e);
} finally {
  cleanup();
}
process.exit(failed ? 1 : 0);

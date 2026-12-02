import { messageAdmin } from "../../sources/discord.ts";
import { APIError } from "../ErrorCode.ts";
import { Handler } from "../types.ts";
import { isDeployAuthorized } from "../util/deployAuth.ts";

const DEPLOY_SECRET = Deno.env.get("DEPLOY_SECRET");
const BUN = Deno.env.get("BUN") ?? `${Deno.env.get("HOME")}/.bun/bin/bun`;
const INSTALL_APP_CONFIG = "/usr/local/sbin/install-app-config";

// Each deployable app co-hosted on this box: where its checkout lives, the
// systemd unit to restart, how to fetch and which ref to move to for a given
// `version`, and an optional build to run before the restart. New apps are added
// here; the POST /deploy contract (token auth + `{ version }` body) is unchanged.
type App = {
  dir: string;
  service: string;
  fetch: string[];
  // The git ref to check out for the requested version.
  target: (version: string) => string;
  // Run in the checkout before the restart (e.g. bundle a client). Optional.
  build?: string[];
  // Install the unit and nginx site the checkout ships under ops/, through the
  // root-owned installer in ops/install_app_config.py.
  installConfig?: boolean;
};

const APPS: Record<string, App> = {
  "emoji-sheep-tag": {
    dir: Deno.env.get("EMOJI_SHEEP_TAG_DIR") ?? "/home/verit/emoji-sheep-tag",
    service: "emojist",
    // Deploys a tag its release workflow pushed.
    fetch: ["git", "fetch", "--tags"],
    target: (version) => version,
    build: [BUN, "install", "--frozen-lockfile"],
    installConfig: true,
  },
  "blocktol": {
    dir: Deno.env.get("BLOCKTOL_DIR") ?? "/home/verit/blocktol",
    service: "blocktol",
    // Deploys the prod branch tip; `version` is the merged commit SHA. The build
    // is the checked-out commit's own `deploy/build` (it rebuilds the gitignored
    // client bundle), so blocktol changes its build without a change here.
    fetch: ["git", "fetch", "origin", "prod"],
    target: (version) => version,
    build: ["./deploy/build"],
  },
  "blocktol-dev": {
    dir: Deno.env.get("BLOCKTOL_DEV_DIR") ?? "/home/ubuntu/blocktol-dev",
    service: "blocktol-dev",
    // Deploys prod's tip or an approved PR's head, so `version` can be on any
    // branch: fetch them all. Boot migrates blocktol-dev, as prod's does prod.
    fetch: ["git", "fetch", "origin"],
    target: (version) => version,
    build: ["./deploy/build"],
  },
  "w3mmd": {
    dir: Deno.env.get("W3MMD_DIR") ?? "/home/ubuntu/w3mmd",
    service: "w3mmd",
    // Deploys the master branch tip; `version` is the merged commit SHA. Cache
    // npm dependencies before restart so a failed download fails the deploy
    // rather than the restarted service.
    fetch: ["git", "fetch", "origin", "master"],
    target: (version) => version,
    build: ["deno", "install"],
  },
  "ephemeral": {
    dir: Deno.env.get("EPHEMERAL_DIR") ?? "/home/ubuntu/ephemeral",
    service: "ephemeral",
    // Same shape as w3mmd: the master tip, npm dependencies cached first.
    fetch: ["git", "fetch", "origin", "master"],
    target: (version) => version,
    build: ["deno", "install"],
  },
  "irrbahn": {
    dir: Deno.env.get("IRRBAHN_DIR") ?? "/data/irrbahn/app",
    // deploy/release does the deploy: it builds the commit as a release of its
    // own, starts it beside the one before, switches nginx to it and lets the
    // old one drain (players finish their races, then reload onto the new one).
    // irrbahn-deployed, restarted after it, only checks that a build is current.
    // See docs/deploy.md in the irrbahn repo.
    service: "irrbahn-deployed",
    // Deploys the master tip; `version` is the merged commit SHA.
    fetch: ["git", "fetch", "origin", "master"],
    target: (version) => version,
    build: ["./deploy/release"],
  },
};

// One deploy per app at a time, in arrival order: two overlapping runs would
// interleave their fetch, checkout and build in the same checkout. A failed run
// doesn't block the next.
const queues = new Map<string, Promise<unknown>>();
const serialize = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  queues.set(key, next);
  return next;
};

const run = async (cmd: string[], cwd?: string) => {
  const proc = new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const { code, stdout, stderr } = await proc.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
};

export const deploy: Handler = async (ctx) => {
  if (!DEPLOY_SECRET) {
    throw new APIError("config_error", "DEPLOY_SECRET not configured", {
      status: 500,
    });
  }

  if (
    !isDeployAuthorized(ctx.req.headers.get("authorization"), DEPLOY_SECRET)
  ) {
    throw new APIError("unauthorized", "Invalid deploy token", { status: 401 });
  }

  const payload = ctx.body as { version?: string; app?: string } | undefined;
  const version = payload?.version;
  if (!version || typeof version !== "string") {
    throw new APIError("bad_request", "Missing or invalid 'version' field", {
      status: 400,
    });
  }

  // Default to emoji-sheep-tag so its existing `{ version }`-only webhook keeps
  // working unchanged.
  const appName = payload?.app ?? "emoji-sheep-tag";
  const app = APPS[appName];
  if (!app) {
    throw new APIError("bad_request", `Unknown app '${appName}'`, {
      status: 400,
    });
  }

  // Report a failed stage to the admin channel and return the error to raise.
  const fail = (stage: string, detail: string) => {
    messageAdmin(
      `Deploy failed: ${appName} ${stage} for ${version}\n\`\`\`\n${detail}\n\`\`\``,
    );
    return new APIError("deploy_failed", `${stage}: ${detail}`, {
      status: 500,
    });
  };

  return await serialize(appName, async () => {
    const fetch = await run(app.fetch, app.dir);
    if (fetch.code !== 0) throw fail("git fetch failed", fetch.stderr);

    const checkout = await run(
      ["git", "checkout", app.target(version)],
      app.dir,
    );
    if (checkout.code !== 0) throw fail("git checkout failed", checkout.stderr);

    if (app.build) {
      const build = await run(app.build, app.dir);
      if (build.code !== 0) throw fail("build failed", build.stderr);
    }

    if (app.installConfig) {
      const install = await run(["sudo", "-n", INSTALL_APP_CONFIG, appName]);
      if (install.code !== 0) {
        throw fail("config install failed", install.stderr);
      }
    }

    const restart = await run(["sudo", "systemctl", "restart", app.service]);
    if (restart.code !== 0) {
      throw fail("systemctl restart failed", restart.stderr);
    }

    // Poll for the service to become active (or fail)
    let serviceStatus = "";
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const result = await run(["systemctl", "is-active", app.service]);
      serviceStatus = result.stdout.trim();
      if (serviceStatus === "active") break;
      if (serviceStatus === "failed") break;
    }

    if (serviceStatus !== "active") {
      const logs = await run([
        "journalctl",
        "-u",
        app.service,
        "--no-pager",
        "-n",
        "20",
      ]);
      messageAdmin(
        `Deploy of ${appName} ${version} failed: service not active (${serviceStatus})\n\`\`\`\n${logs.stdout}\n\`\`\``,
      );
      throw new APIError(
        "deploy_failed",
        `Service not active after restart: ${serviceStatus}`,
        { status: 500 },
      );
    }

    messageAdmin(`Deployed ${appName} ${version}`);
    return { ok: true, app: appName, version };
  });
};

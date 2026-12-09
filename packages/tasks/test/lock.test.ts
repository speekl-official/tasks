import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { treeLockPath, withTreeLock } from "../src/core/lock.js";
import { LOCK_STALE_MS } from "../src/core/types.js";
import { isTaskError } from "../src/errors.js";
import { buildBin } from "./built-bin.js";
import type { Sandbox } from "./helpers.js";
import { ISOLATED_CONFIG_ENV, treeSandbox } from "./helpers.js";

let tasksDir: string;

beforeEach(async () => {
  tasksDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-tasks-lock-"));
});

afterEach(async () => {
  await fs.rm(tasksDir, { recursive: true, force: true });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

async function backdate(file: string, ms: number): Promise<void> {
  const past = new Date(Date.now() - ms);
  await fs.utimes(file, past, past);
}

describe("tree locking", () => {
  it("serializes work and releases the lock afterwards", async () => {
    expect(await withTreeLock(tasksDir, async () => "done")).toBe("done");
    // A second acquisition proves the first released.
    expect(await withTreeLock(tasksDir, async () => "again")).toBe("again");
    await expect(fs.stat(treeLockPath(tasksDir))).rejects.toThrow();
  });

  it("holds one lock for the whole tree at .locks/tree.lock", async () => {
    const file = path.join(tasksDir, ".locks", "tree.lock");
    expect(treeLockPath(tasksDir)).toBe(file);
    await withTreeLock(tasksDir, async () => {
      const payload = JSON.parse(await fs.readFile(file, "utf8")) as Record<
        string,
        unknown
      >;
      expect(payload).toMatchObject({
        pid: process.pid,
        hostname: os.hostname(),
      });
      expect(typeof payload.timestamp).toBe("string");
    });
  });

  it("refuses a concurrent holder with a conflict error", async () => {
    const held = deferred();
    const first = withTreeLock(tasksDir, async () => {
      await held.promise;
      return "first";
    });
    // Give the first acquisition a turn to create the lock file.
    await tick();

    try {
      await withTreeLock(tasksDir, async () => "second", { waitMs: 0 });
      expect.unreachable("second acquisition should have been refused");
    } catch (err) {
      expect(isTaskError(err)).toBe(true);
      if (isTaskError(err)) {
        expect(err.exitCode).toBe(4);
        expect(err.details).toMatchObject({
          lock: treeLockPath(tasksDir),
          holder: { pid: process.pid },
        });
      }
    }

    held.resolve();
    expect(await first).toBe("first");
  });

  it("gives up after the wait budget while the holder keeps working", async () => {
    const held = deferred();
    const first = withTreeLock(tasksDir, () => held.promise);
    await tick();

    const started = Date.now();
    await expect(
      withTreeLock(tasksDir, async () => "late", { waitMs: 150 }),
    ).rejects.toMatchObject({ exitCode: 4 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);

    held.resolve();
    await first;
  });

  it("waits for a holder that finishes within the budget", async () => {
    const held = deferred();
    const first = withTreeLock(tasksDir, () => held.promise);
    await tick();

    const second = withTreeLock(tasksDir, async () => "second");
    await tick(50);
    held.resolve();

    expect(await second).toBe("second");
    await first;
  });

  it("never lets two holders overlap", async () => {
    let inside = 0;
    let most = 0;
    const work = async () => {
      inside += 1;
      most = Math.max(most, inside);
      await tick(5);
      inside -= 1;
    };

    await Promise.all(
      Array.from({ length: 8 }, () => withTreeLock(tasksDir, work)),
    );
    expect(most).toBe(1);
  });

  it("reclaims a stale lock left by a crashed process", async () => {
    const lockFile = treeLockPath(tasksDir);
    await fs.mkdir(path.dirname(lockFile), { recursive: true });
    await fs.writeFile(lockFile, JSON.stringify({ pid: 999999 }), "utf8");
    await backdate(lockFile, LOCK_STALE_MS + 1_000);

    expect(
      await withTreeLock(tasksDir, async () => "recovered", { waitMs: 0 }),
    ).toBe("recovered");
  });

  it("does not reclaim a lock younger than the threshold", async () => {
    const lockFile = treeLockPath(tasksDir);
    await fs.mkdir(path.dirname(lockFile), { recursive: true });
    await fs.writeFile(lockFile, JSON.stringify({ pid: 999999 }), "utf8");
    await backdate(lockFile, LOCK_STALE_MS - 2_000);

    await expect(
      withTreeLock(tasksDir, async () => "nope", { waitMs: 0 }),
    ).rejects.toMatchObject({ exitCode: 4 });
  });

  it("keeps a long-held lock fresh so it is not reclaimed", async () => {
    const lockFile = treeLockPath(tasksDir);
    await withTreeLock(
      tasksDir,
      async () => {
        // As if the holder had been working for longer than the threshold.
        await backdate(lockFile, LOCK_STALE_MS + 1_000);
        await tick(60);
        const age = Date.now() - (await fs.stat(lockFile)).mtimeMs;
        expect(age).toBeLessThan(LOCK_STALE_MS);
        await expect(
          withTreeLock(tasksDir, async () => "stolen", { waitMs: 0 }),
        ).rejects.toMatchObject({ exitCode: 4 });
      },
      { refreshMs: 20 },
    );
  });

  it("stops touching the lock once it is released", async () => {
    const lockFile = treeLockPath(tasksDir);
    let payload = "";
    await withTreeLock(
      tasksDir,
      async () => {
        payload = await fs.readFile(lockFile, "utf8");
      },
      { refreshMs: 10 },
    );
    // The same payload again, as if this process took the lock once more.
    await fs.writeFile(lockFile, payload, "utf8");
    await backdate(lockFile, 5_000);
    await tick(40);
    const age = Date.now() - (await fs.stat(lockFile)).mtimeMs;
    expect(age).toBeGreaterThanOrEqual(4_000);
  });

  it("clears a reclaim guard abandoned by a crashed reclaimer", async () => {
    const lockFile = treeLockPath(tasksDir);
    await fs.mkdir(path.dirname(lockFile), { recursive: true });
    for (const file of [lockFile, `${lockFile}.reclaim`]) {
      await fs.writeFile(file, "{}", "utf8");
      await backdate(file, LOCK_STALE_MS + 1_000);
    }

    expect(await withTreeLock(tasksDir, async () => "recovered")).toBe(
      "recovered",
    );
  });

  it("releases the lock even when the body throws", async () => {
    await expect(
      withTreeLock(tasksDir, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(await withTreeLock(tasksDir, async () => "free")).toBe("free");
  });

  it("leaves alone a lock that another process took over", async () => {
    const lockFile = treeLockPath(tasksDir);
    await withTreeLock(tasksDir, async () => {
      // As if this holder had gone stale and been reclaimed meanwhile.
      await fs.writeFile(lockFile, JSON.stringify({ pid: 1 }), "utf8");
    });
    expect(JSON.parse(await fs.readFile(lockFile, "utf8"))).toEqual({ pid: 1 });
  });
});

describe("a dry run's .locks/", () => {
  const locks = () => path.join(tasksDir, ".locks");

  it("is removed by the dry run that made it, and kept when it was there", async () => {
    await withTreeLock(tasksDir, async () => "dry", { leaveNoTrace: true });
    expect(await fs.readdir(tasksDir)).toEqual([]);
    await fs.mkdir(locks());
    await withTreeLock(tasksDir, async () => "dry", { leaveNoTrace: true });
    expect(await fs.readdir(locks())).toEqual([]);
  });

  it("is removed by a waiting dry run that made it again after the first removed it", async () => {
    // Another holder, in a .locks/ the waiting dry run did not make.
    await fs.mkdir(locks());
    await fs.writeFile(treeLockPath(tasksDir), "{}", "utf8");
    const started = deferred();
    const second = withTreeLock(
      tasksDir,
      async () => {
        started.resolve();
        return "second";
      },
      { leaveNoTrace: true, waitMs: 60_000 },
    );
    await tick(50);
    // The holder was a dry run that made .locks/ and takes it away whole.
    // An atomic rename: the waiting run never sees the lock gone and the
    // directory still there.
    const gone = `${tasksDir}-gone`;
    await fs.rename(locks(), gone);
    expect(await second).toBe("second");
    expect(await fs.readdir(tasksDir)).toEqual([]);
    await fs.rm(gone, { recursive: true, force: true });
  });

  it("is removed when two dry runs overlap on a tree without it", async () => {
    const release = deferred();
    const holding = deferred();
    const first = withTreeLock(
      tasksDir,
      async () => {
        holding.resolve();
        await release.promise;
      },
      { leaveNoTrace: true },
    );
    await holding.promise;
    const second = withTreeLock(tasksDir, async () => "second", {
      leaveNoTrace: true,
      waitMs: 60_000,
    });
    await tick(50);
    release.resolve();
    await first;
    expect(await second).toBe("second");
    expect(await fs.readdir(tasksDir)).toEqual([]);
  });

  /**
   * Run a dry run on a tree without `.locks/`, and at the instant between
   * its release of the lock and its removal of the directory let `behind`
   * take the lock: staged at that removal, which waits until the other run
   * holds the lock.
   */
  async function withARunBehind(
    behind: (body: () => Promise<string>) => Promise<string>,
    then: (runs: {
      first: Promise<string>;
      second: () => Promise<string>;
      leave: () => void;
    }) => Promise<void>,
  ): Promise<void> {
    const entered = deferred();
    const leave = deferred();
    let second: Promise<string> | undefined;
    const rmdir = fs.rmdir.bind(fs);
    const spy = vi
      .spyOn(fs, "rmdir")
      .mockImplementation(async (target: Parameters<typeof fs.rmdir>[0]) => {
        if (second === undefined) {
          second = behind(async () => {
            entered.resolve();
            await leave.promise;
            return "second";
          });
          await entered.promise;
        }
        return rmdir(target);
      });
    try {
      const first = withTreeLock(tasksDir, async () => "first", {
        leaveNoTrace: true,
      });
      await entered.promise;
      await then({ first, second: () => second!, leave: leave.resolve });
    } finally {
      spy.mockRestore();
    }
  }

  it("is removed by the dry run that made it after another dry run that took the lock behind it", async () => {
    await withARunBehind(
      (body) => withTreeLock(tasksDir, body, { leaveNoTrace: true }),
      async ({ first, second, leave }) => {
        // The second did not make the directory and will not remove it:
        // the first waits for it.
        let done = false;
        void first.then(() => {
          done = true;
        });
        await tick(60);
        expect(done).toBe(false);
        expect(await fs.readdir(locks())).toEqual(["tree.lock"]);
        leave();
        expect(await second()).toBe("second");
        expect(await first).toBe("first");
        expect(await fs.readdir(tasksDir)).toEqual([]);
      },
    );
  });

  it("is left to a real run that took the lock behind the dry run that made it", async () => {
    await withARunBehind(
      (body) => withTreeLock(tasksDir, body),
      async ({ first, second, leave }) => {
        // A real run's lock: the directory is its own now, and nothing is
        // waited for.
        expect(await first).toBe("first");
        expect(await fs.readdir(locks())).toEqual(["tree.lock"]);
        leave();
        expect(await second()).toBe("second");
        expect(await fs.readdir(locks())).toEqual([]);
      },
    );
  });

  it("is left where a session's file came into it meanwhile", async () => {
    await withARunBehind(
      async (body) => {
        await fs.mkdir(path.join(locks(), "sessions"), { recursive: true });
        return body();
      },
      async ({ first, second, leave }) => {
        expect(await first).toBe("first");
        leave();
        expect(await second()).toBe("second");
        expect(await fs.readdir(locks())).toEqual(["sessions"]);
      },
    );
  });

  it("names the holder of a dry run's lock as it names any other", async () => {
    const release = deferred();
    const holding = deferred();
    const first = withTreeLock(
      tasksDir,
      async () => {
        holding.resolve();
        await release.promise;
      },
      { leaveNoTrace: true },
    );
    await holding.promise;
    const refused = await withTreeLock(tasksDir, async () => "second", {
      waitMs: 0,
    }).catch((err: unknown) => err);
    release.resolve();
    await first;
    expect(isTaskError(refused) && refused.details?.holder).toEqual({
      pid: process.pid,
      hostname: os.hostname(),
      timestamp: expect.any(String),
    });
  });
});

describe.skipIf(process.platform === "win32")(
  "a command ended by a signal while it holds the lock",
  () => {
    let bin: string;
    let removeBin: () => Promise<void>;
    let sandbox: Sandbox;

    beforeAll(async () => {
      ({ bin, remove: removeBin } = await buildBin());
    }, 60_000);

    afterAll(async () => {
      await removeBin();
    });

    afterEach(async () => {
      await sandbox?.cleanup();
    });

    it("removes its lock and the .locks/ its dry run made, and ends by that signal", async () => {
      sandbox = await treeSandbox({ tasks: { x: {} } });
      const lock = treeLockPath(sandbox.tasksDir);
      await fs.rm(path.dirname(lock), { recursive: true, force: true });
      // config.yml as a FIFO: each read of it waits for a write. It is fed
      // until the command holds the lock; its read there then waits.
      const config = path.join(sandbox.tasksDir, "config.yml");
      const text = await fs.readFile(config, "utf8");
      await fs.rm(config);
      expect(spawnSync("mkfifo", [config]).status).toBe(0);

      const child = spawn(process.execPath, [bin, "defer", "x", "--dry-run"], {
        cwd: sandbox.dir,
        env: {
          ...process.env,
          ...ISOLATED_CONFIG_ENV,
          TASKS_ACTOR: "tester",
          TASKS_SESSION: undefined,
        },
        stdio: ["ignore", "ignore", "ignore"],
      });
      const ended = new Promise<NodeJS.Signals | null>((resolve) => {
        child.on("close", (_code, signal) => resolve(signal));
      });
      const held = async (ms: number): Promise<boolean> => {
        for (const until = Date.now() + ms; Date.now() < until; ) {
          if (
            await fs.stat(lock).then(
              () => true,
              () => false,
            )
          )
            return true;
          await tick(20);
        }
        return false;
      };
      let feeds = 0;
      while (!(await held(3_000))) {
        feeds += 1;
        expect(feeds).toBeLessThan(10);
        await fs.writeFile(config, text, "utf8");
      }

      child.kill("SIGTERM");
      expect(await ended).toBe("SIGTERM");
      await fs.rm(config);
      expect(await fs.readdir(sandbox.tasksDir)).not.toContain(".locks");
    }, 60_000);
  },
);

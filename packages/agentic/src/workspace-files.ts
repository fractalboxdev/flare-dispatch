// Trusted workspace access never follows a job-controlled link. The supervised launcher ends every job descendant
// before returning, so these checks and file operations run while no job process can replace their parents.
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  type FileHandle,
} from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

const refused = (path: string): never => {
  throw new Error(`unsafe workspace path: ${path}`);
};
const beneath = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** macOS exposes these system directories through aliases outside every job's control. */
const systemPath = async (path: string) => {
  const alias =
    process.platform === "darwin" ? /^\/(?:var|tmp|etc)(?=\/|$)/.exec(path)?.[0] : undefined;
  return alias === undefined ? path : join(await realpath(alias), path.slice(alias.length));
};

/** Every component, including the supplied root, must be a directory and must not be a symbolic link. */
const directory = async (path: string, create = false): Promise<void> => {
  let parent = parse(path).root;
  for (const part of path.slice(parent.length).split(sep).filter(Boolean)) {
    parent = join(parent, part);
    if (create)
      await mkdir(parent, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e;
      });
    const stat = await lstat(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) refused(parent);
  }
};

const regular = async (file: FileHandle, path: string) => {
  const stat = await file.stat();
  // A hard link can name an inode outside the workspace even when every path component is inside it.
  if (!stat.isFile() || stat.nlink !== 1) refused(path);
  return stat;
};

/** Access rooted at a trusted job directory. Absolute paths and relative paths share the same containment checks. */
export const workspaceFiles = (root: string) => {
  const original = resolve(root);
  const pathOf = async (path: string, parents = false) => {
    const base = await systemPath(original);
    const absolute = await systemPath(resolve(original, path));
    if (!beneath(base, absolute)) refused(path);
    await directory(base, parents);
    await directory(dirname(absolute), parents);
    return absolute;
  };
  const read = async (path: string, limit = 64 * 1024 * 1024): Promise<Buffer> => {
    const absolute = await pathOf(path);
    const file = await open(
      absolute,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await regular(file, path);
      if (stat.size > limit) refused(path);
      return await file.readFile();
    } finally {
      await file.close();
    }
  };
  const write = async (
    path: string,
    bytes: string | Uint8Array,
    options: {
      readonly exclusive?: boolean;
      readonly mode?: number;
      readonly parents?: boolean;
    } = {},
  ): Promise<void> => {
    const absolute = await pathOf(path, options.parents);
    const file = await open(
      absolute,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        (options.exclusive ? constants.O_EXCL : 0),
      options.mode ?? 0o600,
    );
    try {
      await regular(file, path);
      await file.truncate(0);
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
  };
  return {
    read,
    write,
    create: async (path: string, mode = 0o600) => {
      const absolute = await pathOf(path);
      return open(
        absolute,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        mode,
      );
    },
    stat: async (path: string) => lstat(await pathOf(path)),
    checkDirectory: async (path: string) => directory(await pathOf(path)),
    link: async (path: string) => readlink(await pathOf(path), { encoding: "buffer" }),
    directory: async (path: string, exclusive = false) => {
      const absolute = await pathOf(path, !exclusive);
      if (exclusive) await mkdir(absolute, { mode: 0o700 });
      await directory(absolute, !exclusive);
      return absolute;
    },
    temporary: async (prefix: string) => mkdtemp(await pathOf(prefix)),
    remove: async (path: string) => {
      const absolute = await pathOf(path);
      if (absolute === (await systemPath(original))) refused(path);
      await rm(absolute, { recursive: true, force: true });
    },
    list: async (path: string): Promise<string[]> => {
      const absolute = await pathOf(path);
      await directory(absolute);
      const walk = async (dir: string): Promise<string[]> => {
        const paths: string[] = [];
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const file = join(dir, entry.name);
          if (entry.isDirectory()) paths.push(...(await walk(file)));
          else if (entry.isFile()) paths.push(relative(await systemPath(original), file));
        }
        return paths;
      };
      return walk(absolute);
    },
  };
};

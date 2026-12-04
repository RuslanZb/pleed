/**
 * The commands the extension shows for installing and running the daemon, in one place. The install
 * command is the README's (tests/onboarding.test.ts checks the README contains it, and that the
 * extras exist in daemon/pyproject.toml): `uv tool install` from the repository, then `pleed setup`.
 */

/** Where `uv tool install` takes pleed from. */
export const INSTALL_SOURCE = "git+https://github.com/Zaitun101/pleed#subdirectory=daemon";
export const SETUP_COMMAND = "pleed setup";
export const SERVE_COMMAND = "pleed serve";
export const PAIR_COMMAND = "pleed pair";
/** uv, which the install command needs. */
export const UV_URL = "https://docs.astral.sh/uv/";

export type InstallOs = "mac" | "linux" | "win";
export const INSTALL_OSES: readonly InstallOs[] = ["mac", "linux", "win"];

/** `chrome.runtime.getPlatformInfo().os` as one of the systems we have a command for. */
export function installOs(os: string): InstallOs {
  return os === "win" ? "win" : os === "mac" ? "mac" : "linux";
}

/** The extras: the local engine (mlx-whisper on Apple silicon, faster-whisper everywhere else) and
 *  the cloud engine, as in the README. */
export function installCommand(os: InstallOs, arch: string): string {
  const local = os === "mac" && arch.startsWith("arm") ? "mlx" : "faster";
  return `uv tool install "pleed[${local},openai] @ ${INSTALL_SOURCE}"`;
}

// Whether the installed crumb is signed in, asked from `crumb auth status`.

import { execFile } from "child_process";

export type AuthState = "ok" | "signedOut" | "missing";

export function runAuth(command: string, action: "status" | "logout"): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, ["auth", action], { timeout: 15_000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.trim() || error.message));
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

export function authState(command: string): Promise<AuthState> {
  return new Promise((resolve) => {
    execFile(command, ["auth", "status"], { timeout: 15_000 }, (error, stdout, stderr) => {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        resolve("missing");
        return;
      }
      // An unreadable status does not lock the chat; a turn reports real errors.
      resolve(/not signed in/i.test(`${stdout}${stderr}`) ? "signedOut" : "ok");
    });
  });
}

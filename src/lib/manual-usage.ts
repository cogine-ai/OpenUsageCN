/** Antigravity calls the live quota service, even from a local CLI. */
export const ANTIGRAVITY_CLI = "antigravity-cli"

export function allowsBatchRefresh(id: string) {
  return id !== ANTIGRAVITY_CLI
}

// Pairing can return only to a known local provider, never to a supplied URL.
export function pairingReturnPath(search: string): "/dsh/" | "/antigravity" {
  const values = new URLSearchParams(search).getAll("next");
  return values.length === 1 && values[0] === "dsh" ? "/dsh/" : "/antigravity";
}

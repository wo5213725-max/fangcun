import type { Health } from "./contracts";

type AndroidGatewayWindow = Pick<Window, "FangcunAndroidGateways">;

/** Shares only Gateway-validated entry points with the native Android shell. */
export function configureAndroidGateways(health: Pick<Health, "clientOrigins">, target: AndroidGatewayWindow): void {
  if (health.clientOrigins === undefined) return;
  target.FangcunAndroidGateways?.configureGateways(
    health.clientOrigins.lan[0] ?? null,
    health.clientOrigins.public[0] ?? null,
  );
}

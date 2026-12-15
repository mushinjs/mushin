import { ProviderError, type ProviderErrorOptions } from '@mushinjs/plugin-providers'

/** Handles URL/form parameters, JSON bodies, and Authorization headers. */
export function redactSecrets(input: string, secrets: readonly string[] = []): string {
  // An upstream diagnostic might quote a bare credential without its field name.
  for (const secret of secrets) if (secret) input = input.replaceAll(secret, '[REDACTED]')
  return input
    .replace(/\bBearer(?:\s+|%20|\+)+[^\s"'&,;<>]+/gi, 'Bearer [REDACTED]')
    .replace(/((?:\b|%3F|%26)(?:token|access_?token|refresh_?token|id_?token(?:_?hint)?|login_hint|client_?secret|code(?:_verifier)?|state|nonce)\b["']?\s*(?:[:=]|%3D)\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s&,;}"'<>]+)/gi, '$1[REDACTED]')
}

export function safeLogger(logger: { warn(message: string): void }) {
  return {
    warn(message: string, error: unknown) {
      logger.warn(redactSecrets(`${message} ${error instanceof Error ? error.message : String(error)}`))
    },
  }
}

/** Never attach a raw response, request or native exception as a publicly visible cause. */
export function failure(
  code: ProviderErrorOptions['code'],
  message: string,
  details: Pick<ProviderErrorOptions, 'requestId' | 'param' | 'upstreamCode' | 'status'> = {},
  secrets?: readonly string[],
) {
  return new ProviderError({
    code, billingMode: 'subscription', message: redactSecrets(message, secrets), status: details.status,
    requestId: details.requestId && redactSecrets(details.requestId, secrets),
    param: details.param && redactSecrets(details.param, secrets),
    upstreamCode: details.upstreamCode && redactSecrets(details.upstreamCode, secrets),
  })
}

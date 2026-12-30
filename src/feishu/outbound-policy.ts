type FeishuFailure = { feishuCode?: number; feishuStatus?: number }

function definitiveFailure(error: unknown): FeishuFailure | undefined {
  if (!error || typeof error !== 'object') return undefined
  const failure = error as FeishuFailure
  return failure.feishuStatus !== undefined && failure.feishuStatus >= 200 && failure.feishuStatus < 500 ? failure : undefined
}

export function threadUnsupported(error: unknown): boolean {
  const failure = definitiveFailure(error)
  return failure?.feishuCode === 230071 && failure.feishuStatus !== 408
}

export function canFallbackReply(error: unknown): boolean {
  const code = definitiveFailure(error)?.feishuCode
  return code === 230011 || code === 230019 || code === 230071
}

export async function retryOutboundRequest<Result>(
  send: () => Promise<Result>,
  wait: (milliseconds: number) => Promise<void> = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
): Promise<Result> {
  for (let attempt = 0; ; attempt++) {
    try { return await send() }
    catch (error) {
      if (definitiveFailure(error)?.feishuCode !== 230020 || attempt >= 2) throw error
      await wait(500 * 2 ** attempt)
    }
  }
}

export async function demoVoiceError(error: unknown, fallback: string) {
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data;
  try {
    const body = (data instanceof Blob ? JSON.parse(await data.text()) : data) as { error?: unknown; code?: unknown } | undefined;
    const code = typeof body?.code === 'string' ? body.code : undefined;
    return { message: typeof body?.error === 'string' ? body.error : fallback, disabled: code === 'demo_voice_disabled', code };
  } catch {
    return { message: fallback, disabled: false };
  }
}

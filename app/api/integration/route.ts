import { NextResponse } from 'next/server';
import { readEmbedConfig } from '@/lib/embed/config';

export const dynamic = 'force-dynamic';

/**
 * Which dashboard origins, if any, may frame this page and drive deployment.
 *
 * The same image serves the public site and every dashboard it is embedded in;
 * the allow-list is runtime configuration, and an empty one means standalone.
 */
export async function GET() {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    return NextResponse.json(readEmbedConfig({
      CONFIGIQ_EMBED_ORIGINS: process.env.CONFIGIQ_EMBED_ORIGINS,
    }), { headers });
  } catch {
    return NextResponse.json(
      { error: 'Invalid ConfigIQ embed configuration' },
      { status: 503, headers },
    );
  }
}

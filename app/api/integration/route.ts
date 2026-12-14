import { NextResponse } from 'next/server';
import { readIntegrationConfig } from '@/lib/rhoai/config';

export const dynamic = 'force-dynamic';

/** Runtime configuration: the same image supports both deployment modes. */
export async function GET() {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    return NextResponse.json(readIntegrationConfig({
      CONFIGIQ_MODE: process.env.CONFIGIQ_MODE,
      CONFIGIQ_RHOAI_ORIGIN: process.env.CONFIGIQ_RHOAI_ORIGIN,
    }), { headers });
  } catch {
    return NextResponse.json(
      { error: 'Invalid ConfigIQ integration configuration' },
      { status: 503, headers },
    );
  }
}

import { NextRequest } from 'next/server'

import { handleManifest } from '@/lib/api/recipes-proxy'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  return handleManifest(req)
}

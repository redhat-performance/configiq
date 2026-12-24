import { NextRequest } from 'next/server'

import { handleCatalog } from '@/lib/api/recipes-proxy'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  return handleCatalog(req)
}

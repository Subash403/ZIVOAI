import { NextResponse } from 'next/server';
import { getGoogleOAuthCredentials } from '@/lib/google-oauth';

export async function GET() {
  const googleEnabled = Boolean(getGoogleOAuthCredentials());
  return NextResponse.json({
    success: true,
    providers: {
      google: googleEnabled,
      emailPassword: true,
    },
  });
}

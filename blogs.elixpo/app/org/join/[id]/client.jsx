'use client';

import { use } from 'react';
import { useSearchParams } from 'next/navigation';
import JoinOrgView from '../../../../src/views/JoinOrgPage';

export default function JoinOrgClient({ params }) {
  const { id } = use(params);
  const searchParams = useSearchParams();
  const inviteToken = searchParams.get('inviteToken');
  return <JoinOrgView inviteId={id} inviteToken={inviteToken} />;
}
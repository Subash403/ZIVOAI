import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Request Custom Project',
  description:
    'Submit bespoke AI, machine learning, or full-stack web application requirements with 8-stage milestone tracking.',
  alternates: {
    canonical: '/projects/custom',
  },
};

export default function CustomProjectLayout({ children }: { children: React.ReactNode }) {
  return children;
}

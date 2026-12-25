import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'AI Project Finder',
  description:
    'Answer a few quick questions about your domain, tech stack, and budget to get matched with ready-to-run Zivo AI architectures.',
  alternates: {
    canonical: '/projects/finder',
  },
};

export default function ProjectFinderLayout({ children }: { children: React.ReactNode }) {
  return children;
}

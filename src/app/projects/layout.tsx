import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Projects Catalog',
  description:
    'Browse ready-to-run AI agents, machine learning pipelines, and full-stack software projects with complete source code and documentation.',
  alternates: {
    canonical: '/projects',
  },
};

export default function ProjectsLayout({ children }: { children: React.ReactNode }) {
  return children;
}

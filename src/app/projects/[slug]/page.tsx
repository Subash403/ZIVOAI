import type { Metadata } from 'next';
import { prisma } from '@/lib/prisma';
import { isProjectPubliclyVisible } from '@/lib/project-visibility';
import ProjectDetailClient from '@/components/ProjectDetailClient';

function formatProjectMetaTitle(rawTitle: string, maxLength = 52): string {
  const clean = rawTitle.trim();
  if (clean.length <= maxLength) return clean;
  const sliced = clean.slice(0, maxLength - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  const base = lastSpace > 24 ? sliced.slice(0, lastSpace) : sliced;
  return `${base.trimEnd()}…`;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;

  try {
    const project = await prisma.project.findFirst({
      where: {
        OR: [{ id: slug }, { slug }],
      },
      select: {
        title: true,
        slug: true,
        shortDescription: true,
        published: true,
        available: true,
      },
    });

    if (!project || !isProjectPubliclyVisible(project)) {
      return {
        title: 'Project Not Found',
        alternates: {
          canonical: `/projects/${slug}`,
        },
      };
    }

    const description =
      project.shortDescription?.trim() ||
      `${project.title} — ready-to-run source code and documentation on Zivo AI.`;

    return {
      title: formatProjectMetaTitle(project.title),
      description,
      alternates: {
        canonical: `/projects/${project.slug}`,
      },
      openGraph: {
        title: `${project.title} | Zivo AI`,
        description,
      },
    };
  } catch {
    return {
      title: 'Project Details',
      alternates: {
        canonical: `/projects/${slug}`,
      },
    };
  }
}

export default async function ProjectDetailsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return <ProjectDetailClient slug={slug} />;
}

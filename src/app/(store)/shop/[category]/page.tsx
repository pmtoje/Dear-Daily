import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { PageFallback } from "@/components/store/page-fallback";
import { getCategories } from "@/lib/catalogue";
import { CatalogueListing, ListingSkeleton } from "@/components/store/catalogue-listing";
import { Breadcrumbs } from "@/components/store/breadcrumbs";

export async function generateStaticParams() {
  const cats = await getCategories();
  return cats.length ? cats.map((c) => ({ category: c.slug })) : [{ category: "__none" }];
}

export async function generateMetadata({ params }: PageProps<"/shop/[category]">): Promise<Metadata> {
  const { category } = await params;
  const c = (await getCategories()).find((x) => x.slug === category);
  if (!c) return {};
  const seo = (c.seo ?? {}) as { title?: string; description?: string };
  return { title: seo.title ?? c.name, description: seo.description ?? c.description ?? undefined, alternates: { canonical: `/shop/${c.slug}` } };
}

export default function CategoryPage(props: PageProps<"/shop/[category]">) {
  // Await params inside Suspense: required for runtime regeneration and unlisted slugs (partial prefetching).
  return (
    <Suspense fallback={<PageFallback />}>
      <CategoryPageContent params={props.params} searchParams={props.searchParams} />
    </Suspense>
  );
}

async function CategoryPageContent({ params, searchParams }: Pick<PageProps<"/shop/[category]">, "params" | "searchParams">) {
  const { category } = await params;
  const c = (await getCategories()).find((x) => x.slug === category);
  if (!c) notFound();
  return (
    <div className="container-page py-10 sm:py-14">
      <Breadcrumbs items={[{ href: "/", label: "Home" }, { href: "/shop", label: "Shop" }, { label: c.name }]} />
      <header className="mb-10 mt-6 max-w-2xl">
        <p className="eyebrow">Category</p>
        <h1 className="display-lg mt-3">{c.name}</h1>
        {c.description && <p className="mt-4 text-lg text-ink-muted">{c.description}</p>}
      </header>
      <Suspense fallback={<ListingSkeleton />}>
        <CatalogueListing searchParams={searchParams} category={c.slug} />
      </Suspense>
    </div>
  );
}

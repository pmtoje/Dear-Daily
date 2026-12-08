import { Suspense } from "react";
import { PageFallback } from "@/components/store/page-fallback";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getCollectionProducts, getCollections } from "@/lib/catalogue";
import { ProductGrid } from "@/components/store/product-card";
import { Breadcrumbs } from "@/components/store/breadcrumbs";

export async function generateStaticParams() {
  const collections = await getCollections();
  return collections.length ? collections.map((c) => ({ slug: c.slug })) : [{ slug: "__none" }];
}

export async function generateMetadata({ params }: PageProps<"/collections/[slug]">): Promise<Metadata> {
  const res = await getCollectionProducts((await params).slug);
  return res ? { title: res.collection.name, description: res.collection.description ?? undefined, alternates: { canonical: `/collections/${res.collection.slug}` } } : {};
}

export default function CollectionPage(props: PageProps<"/collections/[slug]">) {
  // Await params inside Suspense: required for runtime regeneration and unlisted slugs (partial prefetching).
  return (
    <Suspense fallback={<PageFallback />}>
      <CollectionPageContent params={props.params} />
    </Suspense>
  );
}

async function CollectionPageContent({ params }: Pick<PageProps<"/collections/[slug]">, "params">) {
  const res = await getCollectionProducts((await params).slug);
  if (!res) notFound();
  return (
    <div className="container-page py-10 sm:py-14">
      <Breadcrumbs items={[{ href: "/", label: "Home" }, { href: "/shop", label: "Shop" }, { label: res.collection.name }]} />
      <header className="mb-10 mt-6 max-w-2xl">
        <p className="eyebrow">Collection</p>
        <h1 className="display-lg mt-3">{res.collection.name}</h1>
        {res.collection.description && <p className="mt-4 text-lg text-ink-muted">{res.collection.description}</p>}
      </header>
      <ProductGrid products={res.products} priorityCount={4} />
    </div>
  );
}

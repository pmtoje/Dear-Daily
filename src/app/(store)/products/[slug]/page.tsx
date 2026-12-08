import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { PageFallback } from "@/components/store/page-fallback";
import { Snowflake, Star, ShieldCheck } from "lucide-react";
import { getAllActiveProducts, getProduct, getSiteSettings, minPrice, type ProductDetail } from "@/lib/catalogue";
import { getAvailability } from "@/lib/availability";
import { siteUrl } from "@/lib/env";
import { formatMoney } from "@/lib/money";
import { formatDate } from "@/lib/utils";
import { Breadcrumbs } from "@/components/store/breadcrumbs";
import { ProductGallery } from "@/components/store/product-gallery";
import { PurchasePanel, type PickOption } from "@/components/store/purchase-panel";
import { ProductGrid } from "@/components/store/product-card";
import { RecentlyViewed } from "@/components/store/recently-viewed";
import { ProductAccordion } from "@/components/store/product-accordion";
import { Markdown } from "@/components/store/markdown";
import { Badge } from "@/components/ui/badge";

export async function generateStaticParams() {
  const all = await getAllActiveProducts();
  return all.length ? all.map((p) => ({ slug: p.slug })) : [{ slug: "__none" }];
}

export async function generateMetadata({ params }: PageProps<"/products/[slug]">): Promise<Metadata> {
  const { slug } = await params;
  const p = await getProduct(slug);
  if (!p) return {};
  const image = p.seo?.image ?? p.images[0]?.url;
  return {
    title: p.seo?.title ?? p.name,
    description: p.seo?.description ?? p.short_description ?? undefined,
    alternates: { canonical: `/products/${p.slug}` },
    openGraph: { title: p.name, description: p.short_description ?? undefined, images: image ? [{ url: image }] : undefined },
  };
}

async function pickOptions(p: ProductDetail): Promise<{ count: number; options: PickOption[] } | undefined> {
  const cfg = p.bundle_config;
  if (p.product_type !== "bundle" || cfg?.mode !== "pick" || !cfg.pick_count) return undefined;
  const all = await getAllActiveProducts();
  const options: PickOption[] = [];
  for (const prod of all) {
    if (prod.product_type !== "standard") continue;
    for (const v of prod.variants) {
      const eligible = cfg.eligible_variant_ids?.length ? cfg.eligible_variant_ids.includes(v.id) : cfg.eligible_category_id ? prod.category?.id === cfg.eligible_category_id : false;
      if (eligible) options.push({ variant_id: v.id, label: `${prod.name} · ${v.name}`, image_url: prod.images[0]?.url ?? null });
    }
  }
  return { count: cfg.pick_count, options };
}

async function LivePurchase({ p, pick }: { p: ProductDetail; pick?: { count: number; options: PickOption[] } }) {
  const availability = await getAvailability(p.variants.map((v) => v.id));
  const anyInStock = p.variants.some((v) => (availability[v.id] ?? 0) > 0);
  const ld = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: p.name,
    description: p.short_description ?? undefined,
    image: p.images.filter((i) => !i.is_placeholder).map((i) => (i.url.startsWith("http") ? i.url : `${siteUrl()}${i.url}`)),
    sku: p.variants[0]?.sku,
    brand: { "@type": "Brand", name: "Dear and Daily" },
    offers: p.variants.map((v) => ({
      "@type": "Offer",
      sku: v.sku,
      name: v.name,
      price: (v.price_minor / 100).toFixed(2),
      priceCurrency: "NGN",
      url: `${siteUrl()}/products/${p.slug}`,
      availability: (availability[v.id] ?? 0) > 0 ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
    })),
  };
  return (
    <>
      <PurchasePanel productName={p.name} variants={p.variants} availability={availability} minQty={p.min_order_qty} maxQty={p.max_order_qty} pick={pick} />
      {!anyInStock && <p className="sr-only">Sold out</p>}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(ld).replace(/</g, "\\u003c") }} />
    </>
  );
}

export default function ProductPage(props: PageProps<"/products/[slug]">) {
  // Await params inside Suspense: required for runtime regeneration and unlisted slugs (partial prefetching).
  return (
    <Suspense fallback={<PageFallback />}>
      <ProductPageContent params={props.params} />
    </Suspense>
  );
}

async function ProductPageContent({ params }: Pick<PageProps<"/products/[slug]">, "params">) {
  const { slug } = await params;
  const [p, settings] = await Promise.all([getProduct(slug), getSiteSettings()]);
  if (!p) notFound();
  const pick = await pickOptions(p);
  const all = await getAllActiveProducts();
  const related = all.filter((x) => x.id !== p.id && (x.category?.id === p.category?.id || x.product_type === p.product_type)).slice(0, 4);
  const avgRating = p.reviews.length ? p.reviews.reduce((a, r) => a + r.rating, 0) / p.reviews.length : null;

  const sections: { title: string; body: React.ReactNode }[] = [];
  if (p.description) sections.push({ title: "Description", body: <Markdown source={p.description} /> });
  if (p.bundle_components.length) sections.push({ title: "What's inside", body: <ul className="list-disc pl-5">{p.bundle_components.map((c) => <li key={c.variant_id}>{c.quantity} × {c.label}</li>)}</ul> });
  if (p.ingredients) sections.push({ title: "Ingredients", body: <p>{p.ingredients}</p> });
  if (p.allergens) sections.push({ title: "Allergens", body: <p>{p.allergens}</p> });
  if (p.nutrition && Object.keys(p.nutrition).length) {
    sections.push({
      title: "Nutrition",
      body: (
        <table className="w-full text-sm">
          <caption className="sr-only">Nutrition information</caption>
          <tbody>{Object.entries(p.nutrition).map(([k, v]) => <tr key={k} className="border-b border-border"><th scope="row" className="py-2 text-left font-medium">{k}</th><td className="py-2 text-right">{v}</td></tr>)}</tbody>
        </table>
      ),
    });
  }
  if (p.storage_instructions || p.shelf_life) sections.push({ title: "Storage & freshness", body: <div className="space-y-2">{p.storage_instructions && <p>{p.storage_instructions}</p>}{p.shelf_life && <p><strong>Shelf life:</strong> {p.shelf_life}</p>}</div> });
  for (const s of p.content_sections ?? []) sections.push({ title: s.title, body: <Markdown source={s.body} /> });

  return (
    <>
      <div className="container-page py-8 sm:py-12">
        <Breadcrumbs items={[{ href: "/", label: "Home" }, { href: "/shop", label: "Shop" }, ...(p.category ? [{ href: `/shop/${p.category.slug}`, label: p.category.name }] : []), { label: p.name }]} />
        <div className="mt-8 grid gap-10 lg:grid-cols-2 lg:gap-16">
          <ProductGallery images={p.images} name={p.name} />
          <div className="lg:py-4">
            <div className="flex flex-wrap items-center gap-2">
              {p.category && <p className="eyebrow">{p.category.name}</p>}
              {p.is_demo && <Badge tone="warning">Demo product</Badge>}
            </div>
            <h1 className="display-lg mt-3">{p.name}</h1>
            {avgRating !== null && settings.commerce.reviews_enabled && (
              <p className="mt-3 flex items-center gap-2 text-sm text-ink-muted">
                <Star className="size-4 fill-berry text-berry" aria-hidden /> {avgRating.toFixed(1)} from {p.reviews.length} verified {p.reviews.length === 1 ? "review" : "reviews"}
              </p>
            )}
            {p.short_description && <p className="mt-5 text-lg leading-relaxed text-charcoal/80">{p.short_description}</p>}
            <div className="mt-8">
              <Suspense fallback={<PurchasePanel productName={p.name} variants={p.variants} minQty={p.min_order_qty} maxQty={p.max_order_qty} pick={pick} />}>
                <LivePurchase p={p} pick={pick} />
              </Suspense>
            </div>
            <ul className="mt-8 grid gap-3 text-sm text-charcoal/80 sm:grid-cols-2">
              {p.requires_cold_chain && <li className="flex items-center gap-2"><Snowflake className="size-4 text-sage" aria-hidden /> Delivered chilled in insulated packaging</li>}
              <li className="flex items-center gap-2"><ShieldCheck className="size-4 text-sage" aria-hidden /> Secure checkout · prices confirmed at payment</li>
              {p.araf_eligible && settings.araf.display && settings.araf.min_order_minor !== null && (
                <li className="flex items-center gap-2 sm:col-span-2">Eligible for Pay with ARAF on orders from {formatMoney(settings.araf.min_order_minor)}, subject to approval</li>
              )}
            </ul>
            {sections.length > 0 && <div className="mt-10"><ProductAccordion sections={sections} /></div>}
          </div>
        </div>
      </div>

      {settings.commerce.reviews_enabled && p.reviews.length > 0 && (
        <section className="container-page py-14" aria-labelledby="reviews-h">
          <h2 id="reviews-h" className="display-md mb-2">Reviews</h2>
          <p className="mb-8 text-sm text-ink-muted">Only customers with a delivered order can leave a review. Reviews are moderated before publishing.</p>
          <div className="grid gap-6 md:grid-cols-2">
            {p.reviews.slice(0, 6).map((r) => (
              <article key={r.id} className="rounded-[1.5rem] bg-white p-6 ring-1 ring-border">
                <p className="flex gap-0.5" aria-label={`${r.rating} out of 5 stars`}>{Array.from({ length: 5 }, (_, i) => <Star key={i} aria-hidden className={i < r.rating ? "size-4 fill-berry text-berry" : "size-4 text-border-strong"} />)}</p>
                {r.title && <h3 className="mt-3 font-display text-lg">{r.title}</h3>}
                {r.body && <p className="mt-2 text-charcoal/80">{r.body}</p>}
                <p className="mt-4 text-sm text-ink-muted">{r.author_name} · {formatDate(r.created_at)}</p>
              </article>
            ))}
          </div>
        </section>
      )}

      {related.length > 0 && (
        <section className="container-page py-14" aria-labelledby="related-h">
          <h2 id="related-h" className="display-md mb-8">You may also like</h2>
          <ProductGrid products={related} />
        </section>
      )}
      <RecentlyViewed current={{ slug: p.slug, name: p.name, image: p.images[0]?.url ?? null }} />
      <p className="sr-only">From {formatMoney(minPrice(p))}</p>
    </>
  );
}

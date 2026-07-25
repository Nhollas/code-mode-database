
export default query<{ productId: number; name: string; revenueCents: number }[]>(
  db
    .select({
      productId: products.id,
      name: products.name,
      revenueCents: sql<number>`sum(${orderItems.quantity} * ${orderItems.unitPriceCents})`,
    })
    .from(orderItems)
    .innerJoin(products, eq(orderItems.productId, products.id))
    .groupBy(products.id)
    .orderBy(desc(sql`sum(${orderItems.quantity} * ${orderItems.unitPriceCents})`))
    .limit(5)
);

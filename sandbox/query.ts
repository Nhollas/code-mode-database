
export default query<{ id: number; name: string; category: string; priceCents: number; stock: number }[]>(
  db
    .select({
      id: products.id,
      name: products.name,
      category: products.category,
      priceCents: products.priceCents,
      stock: products.stock,
    })
    .from(products)
    .where(
      notInArray(
        products.id,
        db.select({ productId: orderItems.productId }).from(orderItems)
      )
    )
    .orderBy(products.id)
);

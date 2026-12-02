import { PRODUCT_NAME } from "@repo/features/product-name";
import { ProductMark, SidebarIdentity } from "@repo/ui";
import type { ReactNode } from "react";

export function ProductIdentity({
  qualifier,
  end,
}: {
  qualifier?: string | undefined;
  end?: ReactNode;
}): React.JSX.Element {
  return (
    <SidebarIdentity
      name={PRODUCT_NAME}
      qualifier={qualifier}
      mark={<ProductMark fill small />}
      replayUnmasked
      end={end}
    />
  );
}

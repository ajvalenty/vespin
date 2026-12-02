import { releaseFields } from "@repo/ui-native";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef } from "react";
import type { KeptWords } from "./use-kept-words.js";

export function useCloseSheet(kept?: Pick<KeptWords, "asking">): () => void {
  const router = useRouter();
  const closing = useRef(false);
  const standing = useRef(true);
  const asking = kept?.asking ?? false;

  useEffect(() => {
    standing.current = true;

    return () => {
      standing.current = false;
    };
  }, []);

  useEffect(() => {
    if (asking) closing.current = false;
  }, [asking]);

  return useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    void releaseFields().then(() => {
      if (standing.current) router.back();
    });
  }, [router]);
}

export function useCloseSheetThen(): (after: () => void) => void {
  const router = useRouter();
  const standing = useRef(true);

  useEffect(() => {
    standing.current = true;

    return () => {
      standing.current = false;
    };
  }, []);

  return useCallback(
    (after) => {
      void releaseFields().then(() => {
        if (!standing.current) return;
        router.back();
        after();
      });
    },
    [router],
  );
}

/**
 * Bundled domain packs as text imports. A compiled executable has no checkout `packs/` directory;
 * the same JSON still passes the same size, symlink and schema checks in the catalog loader.
 */
import biostatistics from "../packs/biostatistics/pack.json" with { type: "text" };
import brainMri from "../packs/brain-mri/pack.json" with { type: "text" };
import genomicsVariants from "../packs/genomics-variants/pack.json" with { type: "text" };
import scrnaSeq from "../packs/scrna-seq/pack.json" with { type: "text" };
import spatialOmics from "../packs/spatial-omics/pack.json" with { type: "text" };

export const BUNDLED_PACKS: ReadonlyArray<{ name: string; text: string }> = [
  { name: "biostatistics/pack.json", text: biostatistics as unknown as string },
  { name: "brain-mri/pack.json", text: brainMri as unknown as string },
  { name: "genomics-variants/pack.json", text: genomicsVariants as unknown as string },
  { name: "scrna-seq/pack.json", text: scrnaSeq as unknown as string },
  { name: "spatial-omics/pack.json", text: spatialOmics as unknown as string },
];

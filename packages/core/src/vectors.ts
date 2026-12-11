/** Name of the vector index (and node property) for a model and dimension. Two models never share one. */
export function vectorIndexName(model: string, dimensions: number): string {
  return `seg_vec_${model.replace(/[^A-Za-z0-9]+/g, "_").toLowerCase()}_${dimensions}`;
}

export interface TableSource {
  name: string;
  text: string;
  kind?: string;
}
export interface Table {
  columns: string[];
  rows: string[][];
}
export interface TableRequirements {
  columns: string[];
  extra: string;
  chart?: {label: string; measure: string};
}
export interface TablePreview extends Table {
  count: number;
}
export interface SummaryTable extends TablePreview {
  tables: number;
  title?: string;
  note?: string;
}
export interface Comparison {
  scale?: number;
  title: string;
  items: {name: string; value: number}[];
}

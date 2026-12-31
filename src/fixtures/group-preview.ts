// Explicitly fictional fixture; never import into production group queries or write operations.
import type { GroupSummaryData } from '../components/groups/group-summary';
import type { QuoteTerms } from '../modules/commitments/quote';
export const previewGroup: GroupSummaryData = {
  name:'عبوات تنظيف سعة ٥ لتر',specification:'عبوة واحدة بمواصفات ثابتة — مثال توضيحي',
  pricePiastres:8000,unitLabel:'عبوة',minimumUnits:20,committedUnits:16,capacityUnits:30,
  cutoffLabel:'١٥ يناير ٢٠٢٧، ٨ مساءً (مثال)',receiptLabel:'استلام من نقطة متفق عليها (مثال)',
};
export const previewTerms:QuoteTerms={version:1,unitPricePiastres:8000,receiptOptions:{pickup:0,delivery:1500}};
export const previewAvailableUnits=previewGroup.capacityUnits-previewGroup.committedUnits;

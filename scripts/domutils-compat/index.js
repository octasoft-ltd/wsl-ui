// Cheerio 1.x and css-select 5 expect the node predicates exported by
// domutils 3. Use the maintained implementations from domhandler directly.
// Remove this adapter and the npm override when Cheerio supports domutils 4.
export * from "domutils-current";
export { isTag, isCDATA, isText, isComment, isDocument, hasChildren } from "domhandler";

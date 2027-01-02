/**
 * A shop's week. The state is what was sold; totals and charts are never stored, the view works them out. So one
 * corrected number changes every chart, and the AI cannot get a total wrong.
 */
import { action, arr, bool, defineUI, doc, int, num, obj, oneOf, opt, str } from "tiny-assistant/define";

export type Product = { name: string; price: number; sold: number[]; before: number[] };
export type Sales = { days: string[]; products: Record<string, Product> };
export type Tile = { show: string; of: string; title: string };
export type Board = { title: string; order: string[]; tiles: Record<string, Tile> };
export type Tasks = Record<string, { text: string; done: boolean }>;

const ID = str({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
const COUNT = int({ minimum: 0 });

export default defineUI({
	docs: {
		sales: doc<Sales>({ version: 1, initial: () => ({ days: [], products: {} }) }),
		board: doc<Board>({ version: 1, initial: () => ({ title: "", order: [], tiles: {} }) }),
		tasks: doc<Tasks>({ version: 1, initial: () => ({}) }),
	},
	actions: {
		setDays: action({
			args: obj({ days: arr(str(), { minItems: 2, maxItems: 14 }) }),
			model: "Name the days of the period, such as Mon. Do this first.",
			run: ({ sales }, a) => {
				if (Object.keys(sales.products).length > 0) throw new Error("there are products already, with their days");
				sales.days = a.days;
			},
		}),
		addProduct: action({
			args: obj({ id: ID, name: str(), price: num({ minimum: 0 }), sold: arr(COUNT), before: arr(COUNT) }),
			model: "Add a product: how many were sold on each day, and on the same days of the period before.",
			run: ({ sales }, { id, ...product }) => {
				if (Object.hasOwn(sales.products, id)) throw new Error(`there is already a product "${id}"`);
				for (const counts of [product.sold, product.before])
					if (counts.length !== sales.days.length)
						throw new Error(`give ${sales.days.length} numbers, one for each day`);
				sales.products[id] = product;
			},
		}),
		setSold: action({
			args: obj({ id: ID, day: COUNT, count: COUNT }),
			model: "Correct how many of a product were sold on a day. Days count from 0.",
			run: ({ sales }, a) => {
				const product = find<Product>(sales.products, a.id);
				if (a.day >= sales.days.length) throw new Error(`there are ${sales.days.length} days, from 0`);
				product.sold[a.day] = a.count;
			},
		}),
		setTitle: action({
			args: obj({ title: str() }),
			model: "Name the board, in a few words.",
			run: ({ board }, a) => {
				board.title = a.title;
			},
		}),
		addTile: action({
			args: obj({
				id: ID,
				show: oneOf(["number", "line", "bars", "table", "tasks"]),
				of: opt(oneOf(["orders", "money"])),
				title: str(),
			}),
			model:
				"Show something on the board. `number`: a total and its change; `line`: day by day against the period before; `bars`: product by product; `table`: every number, which the user can correct; `tasks`: what to do. `of` is what to count: orders (the default) or money. The board works out the numbers from the products: never write them yourself.",
			run: ({ board }, { id, ...tile }) => {
				if (Object.hasOwn(board.tiles, id)) throw new Error(`there is already a tile "${id}"`);
				board.tiles[id] = { ...tile, of: tile.of ?? "orders" };
				board.order.push(id);
			},
		}),
		removeTile: action({
			args: obj({ id: ID }),
			model: "Take a tile off the board.",
			run: ({ board }, a) => {
				find(board.tiles, a.id);
				delete board.tiles[a.id];
				board.order.splice(board.order.indexOf(a.id), 1);
			},
		}),
		addTask: action({
			args: obj({ id: ID, text: str() }),
			model: "Add something to do, one short sentence. It shows in a `tasks` tile.",
			run: ({ tasks }, a) => {
				if (Object.hasOwn(tasks, a.id)) throw new Error(`there is already a task "${a.id}"`);
				tasks[a.id] = { text: a.text, done: false };
			},
		}),
		tick: action({
			args: obj({ id: ID, done: bool() }),
			model: "Mark a task done, or not.",
			run: ({ tasks }, a) => {
				find<Tasks[string]>(tasks, a.id).done = a.done;
			},
		}),
	},
});

function find<T>(items: Record<string, T>, id: string): T {
	const item = Object.hasOwn(items, id) ? items[id] : undefined;
	if (!item) throw new Error(`there is no "${id}"`);
	return item;
}

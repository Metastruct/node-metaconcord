import {
	AST_NODE_TYPES,
	ESLintUtils,
	type TSESLint,
	type TSESTree,
} from "@typescript-eslint/utils";
import { extname } from "node:path";
import type { Node, Type } from "typescript";

/* eslint-disable unicorn/no-useless-recursion */

type MessageIds = "unexecuted" | "awaitedBuilder";

function unwrap(node: TSESTree.Expression): TSESTree.Expression {
	switch (node.type) {
		case AST_NODE_TYPES.TSAsExpression:
		case AST_NODE_TYPES.TSTypeAssertion:
		case AST_NODE_TYPES.TSNonNullExpression:
		case AST_NODE_TYPES.TSSatisfiesExpression:
		case AST_NODE_TYPES.ChainExpression:
			return unwrap(node.expression);

		case AST_NODE_TYPES.UnaryExpression:
			return node.operator === "void" ? unwrap(node.argument) : node;

		default:
			return node;
	}
}

const typescriptExtensions: ReadonlySet<string> = new Set([".ts", ".tsx", ".mts", ".cts"]);

export default {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow discarded, unexecuted Kysely query builders",
		},
		schema: [],
		messages: {
			unexecuted:
				"This query has not been executed. Call .execute(), " +
                ".executeTakeFirst(), or another execution method.",
			awaitedBuilder:
				"Awaiting a query builder does not execute it. " +
                "Call an execution method before awaiting it.",
		},
	},

	create(context) {
		const extension = extname(context.filename).toLowerCase();

		if (!typescriptExtensions.has(extension)) {
			return {};
		}

		const services = ESLintUtils.getParserServices(context);
		const checker = services.program.getTypeChecker();

		function hasMethod(
			type: Type,
			name: string,
			location: Node,
		): boolean {
			const property = checker.getPropertyOfType(type, name);

			if (!property) {
				return false;
			}

			const propertyType = checker.getTypeOfSymbolAtLocation(
				property,
				location,
			);

			return propertyType.getCallSignatures().length > 0;
		}

		function isQueryBuilderType(
			type: Type,
			location: Node,
		): boolean {
			// Treat a union as a potential query builder if any branch is one.
			if (type.isUnion()) {
				return type.types.some((member) =>
					isQueryBuilderType(member, location),
				);
			}

			// Resolve generic constraints where available.
			const constraint = checker.getBaseConstraintOfType(type);

			if (constraint && constraint !== type) {
				return isQueryBuilderType(constraint, location);
			}

			// Structural detection covers select/insert/update/delete,
			// schema builders, and raw SQL builders.
			return ["execute", "compile", "toOperationNode"].every((name) =>
				hasMethod(type, name, location),
			);
		}

		function isQueryBuilder(node: TSESTree.Expression): boolean {
			const tsNode = services.esTreeNodeToTSNodeMap.get(node);
			const type = checker.getTypeAtLocation(tsNode);

			return isQueryBuilderType(type, tsNode);
		}

		return {
			ExpressionStatement(node) {
				const expression = unwrap(node.expression);

				// Handled by the AwaitExpression visitor.
				if (expression.type === AST_NODE_TYPES.AwaitExpression) {
					return;
				}

				if (isQueryBuilder(expression)) {
					context.report({
						node: expression,
						messageId: "unexecuted",
					});
				}
			},

			AwaitExpression(node) {
				const argument = unwrap(node.argument);

				if (isQueryBuilder(argument)) {
					context.report({
						node,
						messageId: "awaitedBuilder",
					});
				}
			},
		};
	},
} satisfies TSESLint.RuleModule<MessageIds, []>;

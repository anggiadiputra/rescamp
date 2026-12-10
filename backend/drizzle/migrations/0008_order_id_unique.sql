-- order_id must be UNIQUE: it is the atomic claim gate in createDomainOrderPayment
-- (double-submit collapse + order-id "generations"). Earlier migrations only
-- created a plain index, so the same intent-derived order_id was reused on
-- every re-order and duplicates already exist. Keep the NEWEST row of each
-- duplicate group on the original id (it is the one a gateway may still call
-- back for) and rename the older rows to `<order_id>-legacy-<id>`.
UPDATE `transactions` `t`
JOIN (
	SELECT `order_id`, MAX(`id`) AS `keep_id`
	FROM `transactions`
	WHERE `order_id` IS NOT NULL
	GROUP BY `order_id`
	HAVING COUNT(*) > 1
) `dup` ON `t`.`order_id` = `dup`.`order_id`
SET `t`.`order_id` = CONCAT(`t`.`order_id`, '-legacy-', `t`.`id`)
WHERE `t`.`id` <> `dup`.`keep_id`;--> statement-breakpoint
DROP INDEX `order_id_idx` ON `transactions`;--> statement-breakpoint
CREATE UNIQUE INDEX `order_id_unique` ON `transactions` (`order_id`);

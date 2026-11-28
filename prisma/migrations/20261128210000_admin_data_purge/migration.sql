-- Super-admin data purge: let one transaction that has explicitly set
-- app.data_purge = 'on' (SET LOCAL, so it ends with the transaction) delete
-- or correct a game's wagering records. Every other session keeps the
-- append-only guarantee, and wallet_ledger, audit logs and approval evidence
-- stay append-only for everyone: the money trail is never deleted.
CREATE OR REPLACE FUNCTION prevent_append_only_mutation() RETURNS trigger AS $$
BEGIN
  IF current_setting('app.data_purge', true) = 'on'
     AND TG_TABLE_NAME ~ '^(greedy|greedy_classic|lucky_77|teen_patti)_(bets|bet_settlements|user_payouts|user_refunds)$' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% rows are append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION prevent_greedy_classic_result_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  -- Super-admin data purge (src/modules/game-admin/data-purge.ts) may delete a
  -- whole round's result inside its own transaction, and nothing else may.
  IF TG_OP = 'DELETE' AND current_setting('app.data_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'greedy classic round results are immutable';
  END IF;
  IF ROW(OLD.id, OLD.round_id, OLD.winning_option_version_id, OLD.algorithm_version,
         OLD.config_version_id, OLD.entropy_digest, OLD.audit_hash, OLD.generated_at)
     IS DISTINCT FROM
     ROW(NEW.id, NEW.round_id, NEW.winning_option_version_id, NEW.algorithm_version,
         NEW.config_version_id, NEW.entropy_digest, NEW.audit_hash, NEW.generated_at) THEN
    RAISE EXCEPTION 'greedy classic round result evidence is immutable';
  END IF;
  IF OLD.revealed_at IS NOT NULL AND NEW.revealed_at IS DISTINCT FROM OLD.revealed_at THEN
    RAISE EXCEPTION 'greedy classic round result reveal timestamp is immutable once recorded';
  END IF;
  IF OLD.revealed_at IS NULL AND NEW.revealed_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF OLD.revealed_at IS NULL AND NEW.revealed_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid greedy classic round result mutation';
END;
$function$
;
CREATE OR REPLACE FUNCTION prevent_greedy_result_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  -- Super-admin data purge (src/modules/game-admin/data-purge.ts) may delete a
  -- whole round's result inside its own transaction, and nothing else may.
  IF TG_OP = 'DELETE' AND current_setting('app.data_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'greedy round results are immutable';
  END IF;
  IF ROW(OLD.id, OLD.round_id, OLD.winning_option_version_id, OLD.algorithm_version,
         OLD.config_version_id, OLD.entropy_digest, OLD.audit_hash, OLD.generated_at)
     IS DISTINCT FROM
     ROW(NEW.id, NEW.round_id, NEW.winning_option_version_id, NEW.algorithm_version,
         NEW.config_version_id, NEW.entropy_digest, NEW.audit_hash, NEW.generated_at) THEN
    RAISE EXCEPTION 'greedy round result evidence is immutable';
  END IF;
  IF OLD.revealed_at IS NOT NULL AND NEW.revealed_at IS DISTINCT FROM OLD.revealed_at THEN
    RAISE EXCEPTION 'greedy round result reveal timestamp is immutable once recorded';
  END IF;
  IF OLD.revealed_at IS NULL AND NEW.revealed_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF OLD.revealed_at IS NULL AND NEW.revealed_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid greedy round result mutation';
END;
$function$
;
CREATE OR REPLACE FUNCTION prevent_lucky_77_result_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  -- Super-admin data purge (src/modules/game-admin/data-purge.ts) may delete a
  -- whole round's result inside its own transaction, and nothing else may.
  IF TG_OP = 'DELETE' AND current_setting('app.data_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'lucky 77 round results are immutable';
  END IF;
  IF ROW(OLD.id, OLD.round_id, OLD.winning_option_version_id, OLD.winning_slot_index, OLD.algorithm_version,
         OLD.config_version_id, OLD.entropy_digest, OLD.audit_hash, OLD.generated_at)
     IS DISTINCT FROM
     ROW(NEW.id, NEW.round_id, NEW.winning_option_version_id, NEW.winning_slot_index, NEW.algorithm_version,
         NEW.config_version_id, NEW.entropy_digest, NEW.audit_hash, NEW.generated_at) THEN
    RAISE EXCEPTION 'lucky 77 round result evidence is immutable';
  END IF;
  IF OLD.revealed_at IS NOT NULL AND NEW.revealed_at IS DISTINCT FROM OLD.revealed_at THEN
    RAISE EXCEPTION 'lucky 77 round result reveal timestamp is immutable once recorded';
  END IF;
  IF OLD.revealed_at IS NULL AND NEW.revealed_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF OLD.revealed_at IS NULL AND NEW.revealed_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid lucky 77 round result mutation';
END;
$function$
;

CREATE OR REPLACE FUNCTION elef_require_derived_metadata_writer()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
DECLARE
  requires_current_writer boolean := false;
BEGIN
  IF TG_TABLE_NAME = 'document_aliases' THEN
    requires_current_writer := true;
  ELSIF TG_OP = 'INSERT' THEN
    requires_current_writer := true;
  ELSIF TG_OP = 'UPDATE' THEN
    requires_current_writer := NEW.source IS DISTINCT FROM OLD.source
      OR NEW.title IS DISTINCT FROM OLD.title
      OR NEW.kind IS DISTINCT FROM OLD.kind
      OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id;
  END IF;

  IF requires_current_writer
     AND current_setting('elef.derived_metadata_writer', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Work search and backlink metadata requires the current application writer'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS works_derived_metadata_writer_guard ON works;
CREATE TRIGGER works_derived_metadata_writer_guard
BEFORE INSERT OR UPDATE OF source, title, kind, workspace_id ON works
FOR EACH ROW EXECUTE FUNCTION elef_require_derived_metadata_writer();

DROP TRIGGER IF EXISTS document_aliases_derived_metadata_writer_guard ON document_aliases;
CREATE TRIGGER document_aliases_derived_metadata_writer_guard
BEFORE INSERT OR UPDATE OR DELETE ON document_aliases
FOR EACH ROW EXECUTE FUNCTION elef_require_derived_metadata_writer();

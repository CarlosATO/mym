-- Respaldo de reversión CxP-10.17: elimina public.cxp_recognize_manual_obligations(bigint[])
DROP FUNCTION IF EXISTS public.cxp_recognize_manual_obligations(bigint[]);
NOTIFY pgrst, 'reload schema';

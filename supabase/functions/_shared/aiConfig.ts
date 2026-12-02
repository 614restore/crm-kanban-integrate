import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Resolves which AI provider key a request uses, server-side only, so the key
// never reaches the phone. Same order as TrussCTR web's api/ai-proxy.ts:
//   1. the signed-in user's personal key (user_ai_configs)
//   2. their company's key (ai_configurations), set by an owner or admin
// There is no platform-wide key.

export type AIProvider = 'openai' | 'anthropic' | 'google' | 'groq';

export interface ResolvedAIConfig {
  provider: AIProvider;
  api_key: string;
  model: string;
  enabled: boolean;
  vision_provider?: AIProvider | null;
  vision_api_key?: string | null;
  vision_model?: string | null;
}

const CONFIG_COLUMNS = 'provider, api_key, model, enabled, vision_provider, vision_api_key, vision_model';

/**
 * Returns null when the bearer token is missing or invalid. A valid user with
 * no key at either level gets { userId, config: null }.
 *
 * companyId is optional: when given, the company key is used only if the user
 * is an active member of that company; otherwise their first active company.
 */
export async function resolveAIConfig(
  authHeader: string | null,
  companyId?: string | null,
): Promise<{ userId: string; config: ResolvedAIConfig | null } | null> {
  if (!authHeader?.startsWith('Bearer ')) return null;
  const admin = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { autoRefreshToken: false, persistSession: false } },
  );

  const { data: { user }, error } = await admin.auth.getUser(authHeader.slice(7));
  if (error || !user) return null;

  const { data: personal } = await admin
    .from('user_ai_configs')
    .select(CONFIG_COLUMNS)
    .eq('user_id', user.id)
    .maybeSingle();
  if (personal?.api_key) return { userId: user.id, config: personal as ResolvedAIConfig };

  let membership = admin
    .from('team_members')
    .select('company_id')
    .eq('user_id', user.id)
    .eq('is_active', true);
  if (companyId) membership = membership.eq('company_id', companyId);
  const { data: member } = await membership.limit(1).maybeSingle();
  if (!member?.company_id) return { userId: user.id, config: null };

  const { data: company } = await admin
    .from('ai_configurations')
    .select(CONFIG_COLUMNS)
    .eq('company_id', member.company_id)
    .maybeSingle();

  return { userId: user.id, config: company?.api_key ? (company as ResolvedAIConfig) : null };
}

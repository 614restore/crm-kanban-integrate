import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { HeartHandshake } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { formatCurrency } from '@/lib/crmData';

/**
 * On a customer's page: the win-back email they were sent and the discount it promised, so whoever
 * quotes them honors it. Shown while the offer is open, and as "won back" once they sign.
 */
export default function WinBackOfferBanner({ contactId }: { contactId: string }) {
  const { data } = useQuery({
    queryKey: ['winback', 'customer', contactId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('winback_outreach')
        .select('status, subject, discount_pct, offer_expires_at, sent_at, recovered_value')
        .eq('customer_id', contactId)
        .in('status', ['sent', 'recovered'])
        .order('sent_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) return null;
      return data as {
        status: 'sent' | 'recovered';
        subject: string;
        discount_pct: number;
        offer_expires_at: string | null;
        sent_at: string;
        recovered_value: number | null;
      } | null;
    },
  });
  if (!data) return null;

  const date = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  const pct = Number(data.discount_pct) || 0;
  const open = data.offer_expires_at ? Date.parse(data.offer_expires_at) > Date.now() : false;

  if (data.status === 'recovered') {
    return (
      <div className="mb-4 rounded-lg border border-green-200 bg-green-50 px-4 py-3 flex items-start gap-3">
        <HeartHandshake size={18} className="text-green-700 mt-0.5 flex-shrink-0" />
        <p className="text-sm text-green-900 min-w-0">
          <strong>Won back</strong> by the Win-Back email of {date(data.sent_at)}
          {data.recovered_value ? ` (${formatCurrency(Number(data.recovered_value))})` : ''}.
          {pct > 0 ? ` They were offered ${pct}% off.` : ''}
        </p>
      </div>
    );
  }
  // Without a discount, or once the offer has ended, there is nothing to honor.
  if (pct <= 0 || !open) return null;
  return (
    <div className="mb-4 rounded-lg border border-orange-200 bg-orange-50 px-4 py-3 flex items-start gap-3">
      <HeartHandshake size={18} className="text-orange-700 mt-0.5 flex-shrink-0" />
      <p className="text-sm text-orange-900 min-w-0">
        <strong>Win-back offer: {pct}% off</strong> if they move forward by {date(data.offer_expires_at!)}. Sent {date(data.sent_at)}. Apply the discount on their quote.
      </p>
    </div>
  );
}

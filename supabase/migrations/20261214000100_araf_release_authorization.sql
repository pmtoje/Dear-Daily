-- Pay with ARAF: retain ordered webhook versions and enforce the Bank's goods-release gate.
alter table public.payment_events
  add column if not exists resource_version bigint;

alter table public.araf_checkout_sessions
  add column if not exists external_application_reference text,
  add column if not exists release_reference text,
  add column if not exists release_status text check (release_status is null or release_status in ('AUTHORIZED', 'SUSPENDED', 'CONSUMED', 'REVOKED')),
  add column if not exists release_authorized boolean not null default false,
  add column if not exists release_authorized_at timestamptz;

create unique index if not exists araf_checkout_sessions_application_reference_idx
  on public.araf_checkout_sessions(external_application_reference)
  where external_application_reference is not null;

create index if not exists payment_events_araf_resource_version_idx
  on public.payment_events(provider, reference, resource_version desc)
  where resource_version is not null;

-- ARAF payment confirmation alone does not authorize release of goods.
create or replace function public.update_fulfilment_status(p_order_id uuid, p_to text, p_note text default null)
returns public.orders language plpgsql security definer set search_path = public as $$
declare
  o public.orders;
  v_from text;
  v_template text;
begin
  perform public.require_permission('orders.write');
  select * into o from public.orders where id = p_order_id for update;
  if not found then raise exception 'ORDER_NOT_FOUND'; end if;
  if p_to = 'cancelled' then raise exception 'USE_CANCEL_ORDER'; end if;
  if p_to = 'refunded' then raise exception 'USE_REFUNDS'; end if;
  if not public.fulfilment_transition_allowed(o.fulfilment_status, p_to) then
    raise exception 'INVALID_TRANSITION: % -> %', o.fulfilment_status, p_to;
  end if;
  if p_to not in ('payment_confirmed') and o.payment_status not in ('paid', 'partially_refunded') then
    raise exception 'ORDER_NOT_PAID';
  end if;
  if p_to = 'payment_confirmed' then raise exception 'PAYMENT_CONFIRMATION_IS_AUTOMATIC'; end if;
  if o.payment_method = 'araf' and not exists (
    select 1 from public.araf_checkout_sessions s
     where s.order_id = o.id and s.release_authorized = true and s.release_status = 'AUTHORIZED'
  ) then
    raise exception 'ARAF_RELEASE_NOT_AUTHORIZED';
  end if;
  if p_to = 'ready_for_pickup' and o.fulfilment_method <> 'pickup' then raise exception 'NOT_A_PICKUP_ORDER'; end if;
  if p_to = 'ready_for_dispatch' and o.fulfilment_method <> 'delivery' then raise exception 'NOT_A_DELIVERY_ORDER'; end if;

  v_from := o.fulfilment_status;
  update public.orders set fulfilment_status = p_to where id = o.id returning * into o;
  insert into public.order_status_history (order_id, kind, from_status, to_status, note, actor_id)
  values (o.id, 'fulfilment', v_from, p_to, p_note, auth.uid());

  update public.deliveries set
    status = case p_to when 'out_for_delivery' then 'out_for_delivery' when 'delivered' then 'delivered'
                       when 'failed_delivery' then 'failed' when 'returned' then 'returned' else status end,
    dispatched_at = case when p_to = 'out_for_delivery' then now() else dispatched_at end,
    delivered_at = case when p_to = 'delivered' then now() else delivered_at end
   where order_id = o.id;

  v_template := case p_to when 'preparing' then 'order_preparing' when 'out_for_delivery' then 'order_dispatched'
                          when 'delivered' then 'order_delivered' end;
  if v_template is not null then perform public.queue_order_notification(o.id, v_template); end if;
  if p_to = 'failed_delivery' then
    perform public.queue_admin_alert('admin_delivery_exception', jsonb_build_object('order_number', o.order_number, 'reason', coalesce(p_note, 'Delivery failed')), o.id);
  end if;
  return o;
end $$;

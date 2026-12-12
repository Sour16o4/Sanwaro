-- Walk-in queue numbers (W-01, W-02, ...) are the order of created_at.
-- created_at defaulted to now() = when the TRANSACTION began, so a join that
-- started first but got the advisory lock last was numbered before walk-ins
-- already shown on the board, shifting their numbers. Stamping clock_timestamp()
-- inside the lock makes created_at follow the real join order.
create or replace function public.join_walkin_queue(
  p_business uuid, p_service uuid, p_customer_name text, p_phone text, p_staff uuid default null)
returns table (booking_id uuid, staff_id uuid, staff_name text, start_at timestamptz,
               wait_minutes int, manage_token uuid)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  b       public.businesses%rowtype;
  sv      public.services%rowtype;
  v_cust  public.customers%rowtype;
  v_from  timestamptz;
  v_today date;
  r       record;
  v_id    uuid;
  v_tok   uuid;
  tries   int := 0;
begin
  select * into b from public.businesses where id = p_business;
  if not found then raise exception 'BUSINESS_NOT_FOUND' using errcode = 'P0001'; end if;
  select * into sv from public.services where id = p_service and business_id = p_business and active;
  if not found then raise exception 'SERVICE_NOT_FOUND' using errcode = 'P0001'; end if;

  insert into public.customers (business_id, name, phone)
  values (p_business, p_customer_name, p_phone)
  on conflict (business_id, phone) do update set phone = excluded.phone
  returning * into v_cust;
  if v_cust.blocked then raise exception 'CUSTOMER_BLOCKED' using errcode = 'P0001'; end if;

  -- walk-ins at one salon are placed one at a time (they are low volume),
  -- so two walk-ins never race for the same gap
  perform pg_advisory_xact_lock(hashtext('walkin:' || p_business::text));

  -- one place in the queue per phone number
  if exists (select 1 from public.bookings bk
             where bk.customer_id = v_cust.id and bk.source = 'walkin'
               and bk.status = 'confirmed' and bk.started_at is null
               and upper(bk.slot) > now()) then
    raise exception 'WALKIN_ALREADY_QUEUED' using errcode = 'P0001';
  end if;

  -- earliest start: next 5-minute mark from now
  v_from  := to_timestamp(ceil(extract(epoch from clock_timestamp()) / 300) * 300);
  v_today := (v_from at time zone b.timezone)::date;

  loop
    tries := tries + 1;

    select x.sid, x.sname, x.s_at into r
    from (
      select st.id as sid, st.name as sname, cand.s_at
      from public.staff st
      join public.staff_services ss on ss.staff_id = st.id and ss.service_id = p_service
      cross join lateral (
        select v_from as s_at
        union
        select upper(bk.slot) from public.bookings bk
         where bk.staff_id = st.id and bk.status in ('held', 'confirmed')
           and upper(bk.slot) > v_from
        union
        select ((v_today + wh.start_time) at time zone b.timezone)
          from public.working_hours wh
         where wh.staff_id = st.id and wh.weekday = extract(dow from v_today)::int
      ) cand
      where st.business_id = p_business and st.active
        and (p_staff is null or st.id = p_staff)
        and cand.s_at >= v_from
        and (cand.s_at at time zone b.timezone)::date = v_today
        and public.slot_in_schedule(st.id, cand.s_at,
              cand.s_at + make_interval(mins => sv.duration_min), b.timezone)
        and not exists (
              select 1 from public.bookings bk
               where bk.staff_id = st.id
                 and bk.slot && tstzrange(cand.s_at,
                       cand.s_at + make_interval(mins => sv.duration_min + b.buffer_min), '[)')
                 and (bk.status = 'confirmed'
                      or (bk.status = 'held' and bk.hold_expires_at > now())))
    ) x
    order by x.s_at, x.sname
    limit 1;

    if not found then raise exception 'NO_GAP_TODAY' using errcode = 'P0001'; end if;

    begin
      update public.bookings set status = 'expired'
       where staff_id = r.sid and status = 'held' and hold_expires_at <= now();

      insert into public.bookings
        (business_id, staff_id, service_id, customer_id, slot, status, source, deposit_paise, booked_name, created_at)
      values
        (p_business, r.sid, p_service, v_cust.id,
         tstzrange(r.s_at, r.s_at + make_interval(mins => sv.duration_min + b.buffer_min), '[)'),
         'confirmed', 'walkin', 0, p_customer_name, clock_timestamp())
      returning id, bookings.manage_token into v_id, v_tok;
      exit;
    exception when exclusion_violation then
      if tries >= 8 then raise exception 'QUEUE_BUSY' using errcode = 'P0001'; end if;
      -- someone took this gap a moment ago: loop and find the next one
    end;
  end loop;

  perform public.schedule_notifications(v_id);

  return query select v_id, r.sid, r.sname, r.s_at,
    greatest(0, ceil(extract(epoch from (r.s_at - now())) / 60))::int, v_tok;
end $$;

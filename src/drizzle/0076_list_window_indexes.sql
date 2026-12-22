CREATE INDEX "load_stop_appointment_start_idx" ON "load_stop" USING btree ("appointment_start");--> statement-breakpoint
CREATE INDEX "load_stop_appointment_end_idx" ON "load_stop" USING btree ("appointment_end") WHERE "load_stop"."appointment_end" is not null;--> statement-breakpoint
CREATE INDEX "trip_stop_actual_arrival_idx" ON "trip_stop" USING btree ("actual_arrival") WHERE "trip_stop"."actual_arrival" is not null;--> statement-breakpoint
CREATE INDEX "trip_stop_actual_departure_idx" ON "trip_stop" USING btree ("actual_departure") WHERE "trip_stop"."actual_departure" is not null;--> statement-breakpoint
CREATE INDEX "trip_stop_eta_idx" ON "trip_stop" USING btree ("eta") WHERE "trip_stop"."eta" is not null;--> statement-breakpoint
CREATE INDEX "trip_stop_appointment_start_idx" ON "trip_stop" USING btree ("appointment_start") WHERE "trip_stop"."appointment_start" is not null;--> statement-breakpoint
CREATE INDEX "trip_stop_appointment_end_idx" ON "trip_stop" USING btree ("appointment_end") WHERE "trip_stop"."appointment_end" is not null;
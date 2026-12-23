# 5. Unclear points in the brief, and what we chose

| Question                                          | Choice                                                                                                            | To change it                                   |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Body of `POST /api/orders`                        | `restaurant_id`, `items` with `name`, `quantity`, `price`, optional `dropoff`. Common alternative spellings work. | `acceptAliases` in `orders/routes.ts`          |
| Does payment accept the order?                    | No. It stays PLACED, and the restaurant may now accept it.                                                        | `payments/service.ts`                          |
| A repeated webhook with a fresh signature         | 200 with `duplicate: true` and no effect, because providers retry                                                 | `payments/service.ts`                          |
| A webhook signed more than 5 minutes ago          | Refused with 401                                                                                                  | `payments/signature.ts`                        |
| Repeating the current status                      | 409, like any other illegal move                                                                                  | `orders/transitions.ts`                        |
| Are test riders online when created?              | Not until their first ping                                                                                        | `EVAL_RIDERS_START_ONLINE`                     |
| Search radius                                     | 3 km, then 6 km, then 10 km. Surge starts at the configured maximum.                                              | `DISPATCH_RADIUS_M`                            |
| Can a customer cancel?                            | Until the food is READY                                                                                           | `orders/transitions.ts`                        |
| Someone else's order                              | 404 rather than 403, so ids cannot be probed                                                                      | `getFor` in `orders/service.ts`                |
| Orders nobody pays for                            | Cancelled after 30 minutes                                                                                        | `UNPAID_EXPIRES_MINUTES`                       |
| Paid orders the restaurant never answers          | Cancelled after 15 minutes and marked REFUND_DUE                                                                  | `UNANSWERED_EXPIRES_MINUTES`                   |
| Orders already picked up when a rider goes silent | Left with that rider and flagged for ops                                                                          | `releaseSilentRiders` in `dispatch/service.ts` |

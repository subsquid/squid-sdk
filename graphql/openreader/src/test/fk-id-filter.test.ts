import {parse} from 'graphql'
import {Dialect} from '../dialect'
import type {OrderBy, Where} from '../ir/args'
import {buildModel, buildSchema} from '../model.schema'
import {EntitySqlPrinter} from '../sql/printer'
import {CountQuery} from '../sql/query'
import {isCockroach, useDatabase, useServer} from './setup'


const schema = `
    type Account @entity {
        id: ID!
        name: String
        owner: Account
    }

    type Transfer @entity {
        id: ID!
        from: Account
        to: Account @disableForeignKeyConstraint
        meta: Meta
    }

    type Meta {
        account: Account
    }
`


describe('filters and sorting on id of FK relation', function () {
    describe('generated sql', function () {
        const model = buildModel(buildSchema(parse(schema)))
        const dbType = isCockroach() ? 'cockroach' : 'postgres'

        function countSql(where: Where): string {
            return new CountQuery(model, dbType, 'Transfer', where).sql
        }

        function listSql(args: {where?: Where, orderBy?: OrderBy}): string {
            return new EntitySqlPrinter(model, dbType, 'Transfer', [], args).printFrom()
        }

        function ref(field: string, where: Where): Where {
            return {op: 'REF', field, where}
        }

        it('id_eq does not join', function () {
            expect(countSql(ref('from', {op: 'eq', field: 'id', value: '1'}))).toBe(
                `SELECT count(*) FROM "transfer" AS "transfer" WHERE "transfer"."from_id" = $1`
            )
        })

        it('id_not_in does not join', function () {
            expect(countSql(ref('from', {op: 'not_in', field: 'id', values: ['1', '2']}))).toBe(
                `SELECT count(*) FROM "transfer" AS "transfer" WHERE "transfer"."from_id" NOT IN ($1, $2)`
            )
        })

        it('id_isNull does not join', function () {
            expect(countSql(ref('from', {op: 'isNull', field: 'id', yes: true}))).toBe(
                `SELECT count(*) FROM "transfer" AS "transfer" WHERE "transfer"."from_id" IS NULL`
            )
        })

        it('AND/OR of id conditions does not join', function () {
            let sql = countSql(ref('from', {
                op: 'OR',
                args: [
                    {op: 'eq', field: 'id', value: '1'},
                    {op: 'AND', args: [
                        {op: 'not_eq', field: 'id', value: '2'},
                        {op: 'startsWith', field: 'id', value: '3'}
                    ]}
                ]
            }))
            expect(sql).not.toContain('JOIN')
            expect(sql).toContain(`"transfer"."from_id" = $1`)
            expect(sql).toContain(`"transfer"."from_id" != $2`)
        })

        it('nested relation is joined once and its FK column is used', function () {
            expect(countSql(ref('from', ref('owner', {op: 'eq', field: 'id', value: '1'})))).toBe(
                `SELECT count(*) FROM "transfer" AS "transfer" ` +
                `LEFT OUTER JOIN "account" "account" ON "account"."id" = "transfer"."from_id" ` +
                `WHERE "account"."owner_id" = $1`
            )
        })

        it('joins when another field is involved', function () {
            let sql = countSql(ref('from', {
                op: 'OR',
                args: [
                    {op: 'eq', field: 'id', value: '1'},
                    {op: 'eq', field: 'name', value: 'a'}
                ]
            }))
            expect(sql).toContain(`LEFT OUTER JOIN "account" "account" ON "account"."id" = "transfer"."from_id"`)
            expect(sql).toContain(`"account"."id" = $1`)
            expect(sql).toContain(`"account"."name" = $2`)
        })

        it('joins when nested relation is filtered by non-id field', function () {
            let sql = countSql(ref('from', {
                op: 'AND',
                args: [
                    {op: 'eq', field: 'id', value: '1'},
                    ref('owner', {op: 'eq', field: 'name', value: 'a'})
                ]
            }))
            expect(sql).toContain(`LEFT OUTER JOIN "account" "account" ON "account"."id" = "transfer"."from_id"`)
            expect(sql).toContain(`"account"."id" = $1`)
        })

        it('joins when FK constraint is disabled', function () {
            expect(countSql(ref('to', {op: 'eq', field: 'id', value: '1'}))).toBe(
                `SELECT count(*) FROM "transfer" AS "transfer" ` +
                `LEFT OUTER JOIN "account" "account" ON "account"."id" = "transfer"."to_id" ` +
                `WHERE "account"."id" = $1`
            )
        })

        it('joins for FK inside of json object', function () {
            let sql = countSql(ref('meta', ref('account', {op: 'eq', field: 'id', value: '1'})))
            expect(sql).toContain(`LEFT OUTER JOIN "account" "account" ON "account"."id" = "transfer"."meta"->>'account'`)
            expect(sql).toContain(`"account"."id" = $1`)
        })

        it('order by id does not join', function () {
            expect(listSql({orderBy: {from: {id: 'ASC'}}})).toBe(
                `FROM "transfer" AS "transfer" ORDER BY "transfer"."from_id" ASC`
            )
        })

        it('order by other field joins', function () {
            let sql = listSql({orderBy: {from: {id: 'ASC', name: 'DESC'}}})
            expect(sql).toContain(`LEFT OUTER JOIN "account" "account" ON "account"."id" = "transfer"."from_id"`)
            expect(sql).toContain(`ORDER BY "account"."id" ASC, "account"."name" DESC`)
        })

        it('order by id joins when FK constraint is disabled', function () {
            let sql = listSql({orderBy: {to: {id: 'ASC'}}})
            expect(sql).toContain(`LEFT OUTER JOIN "account" "account" ON "account"."id" = "transfer"."to_id"`)
            expect(sql).toContain(`ORDER BY "account"."id" ASC`)
        })
    })

    describe('query results', function () {
        useDatabase([
            'create table account (id text primary key, name text, owner_id text references account(id))',
            'create table transfer (id text primary key, from_id text references account(id), to_id text, meta jsonb)',
            `insert into account (id, name) values ('1', 'Alice')`,
            `insert into account (id, name, owner_id) values ('2', 'Bob', '1')`,
            `insert into account (id, name, owner_id) values ('3', 'Carol', '2')`,
            `insert into transfer (id, from_id, to_id) values ('t1', '1', '2')`,
            `insert into transfer (id, from_id, to_id) values ('t2', '2', 'missing')`,
            `insert into transfer (id, from_id, to_id) values ('t3', '3', null)`,
            `insert into transfer (id, from_id, to_id) values ('t4', null, '1')`,
        ])

        describe(Dialect.OpenCrud, function () {
            const client = useServer(schema)

            it('id_eq', function () {
                return client.test(`
                    query {
                        transfers(where: {from: {id_eq: "2"}}) { id }
                    }
                `, {
                    transfers: [{id: 't2'}]
                })
            })

            it('id_not_eq skips rows with null FK', function () {
                return client.test(`
                    query {
                        transfers(where: {from: {id_not_eq: "2"}} orderBy: id_ASC) { id }
                    }
                `, {
                    transfers: [{id: 't1'}, {id: 't3'}]
                })
            })

            it('id_in', function () {
                return client.test(`
                    query {
                        transfers(where: {from: {id_in: ["1", "3", "missing"]}} orderBy: id_ASC) { id }
                    }
                `, {
                    transfers: [{id: 't1'}, {id: 't3'}]
                })
            })

            it('id_not_in skips rows with null FK', function () {
                return client.test(`
                    query {
                        transfers(where: {from: {id_not_in: ["1", "3"]}} orderBy: id_ASC) { id }
                    }
                `, {
                    transfers: [{id: 't2'}]
                })
            })

            it('id_isNull', function () {
                return client.test(`
                    query {
                        yes: transfers(where: {from: {id_isNull: true}} orderBy: id_ASC) { id }
                        no: transfers(where: {from: {id_isNull: false}} orderBy: id_ASC) { id }
                    }
                `, {
                    yes: [{id: 't4'}],
                    no: [{id: 't1'}, {id: 't2'}, {id: 't3'}]
                })
            })

            it('AND/OR of id conditions', function () {
                return client.test(`
                    query {
                        transfers(
                            where: {from: {OR: [{id_eq: "1"}, {id_gt: "1", AND: {id_not_eq: "2"}}]}}
                            orderBy: id_ASC
                        ) { id }
                    }
                `, {
                    transfers: [{id: 't1'}, {id: 't3'}]
                })
            })

            it('gives the same result as a filter forcing the join', function () {
                return client.test(`
                    query {
                        direct: transfers(where: {from: {id_not_in: ["1"]}} orderBy: id_ASC) { id }
                        joined: transfers(where: {from: {id_not_in: ["1"], name_not_eq: "nobody"}} orderBy: id_ASC) { id }
                    }
                `, {
                    direct: [{id: 't2'}, {id: 't3'}],
                    joined: [{id: 't2'}, {id: 't3'}]
                })
            })

            it('nested relation', function () {
                return client.test(`
                    query {
                        transfers(where: {from: {owner: {id_eq: "1"}}}) { id }
                    }
                `, {
                    transfers: [{id: 't2'}]
                })
            })

            it('works together with requested relation fields', function () {
                return client.test(`
                    query {
                        transfers(where: {from: {id_not_in: ["1"]}} orderBy: id_ASC) {
                            id
                            from { id name }
                        }
                    }
                `, {
                    transfers: [
                        {id: 't2', from: {id: '2', name: 'Bob'}},
                        {id: 't3', from: {id: '3', name: 'Carol'}}
                    ]
                })
            })

            it('connection total count', function () {
                return client.test(`
                    query {
                        transfersConnection(where: {from: {id_not_in: ["1"]}} orderBy: id_ASC) {
                            totalCount
                        }
                    }
                `, {
                    transfersConnection: {totalCount: 2}
                })
            })

            it('order by id of relation', function () {
                return client.test(`
                    query {
                        asc: transfers(orderBy: from_id_ASC_NULLS_FIRST) { id }
                        desc: transfers(orderBy: from_id_DESC_NULLS_LAST) { id }
                    }
                `, {
                    asc: [{id: 't4'}, {id: 't1'}, {id: 't2'}, {id: 't3'}],
                    desc: [{id: 't3'}, {id: 't2'}, {id: 't1'}, {id: 't4'}]
                })
            })

            it('dangling reference is still not matched when FK constraint is disabled', function () {
                return client.test(`
                    query {
                        eq: transfers(where: {to: {id_eq: "missing"}}) { id }
                        notIn: transfers(where: {to: {id_not_in: ["1"]}} orderBy: id_ASC) { id }
                        isNull: transfers(where: {to: {id_isNull: true}} orderBy: id_ASC) { id }
                        order: transfers(orderBy: [to_id_ASC_NULLS_FIRST, id_ASC]) { id }
                    }
                `, {
                    eq: [],
                    notIn: [{id: 't1'}],
                    isNull: [{id: 't2'}, {id: 't3'}],
                    order: [{id: 't2'}, {id: 't3'}, {id: 't4'}, {id: 't1'}]
                })
            })
        })

        describe(Dialect.TheGraph, function () {
            const client = useServer(schema, {dialect: Dialect.TheGraph})

            it('id filters', function () {
                return client.test(`
                    query {
                        eq: transfers(where: {from_: {id: "2"}}) { id }
                        notIn: transfers(where: {from_: {id_not_in: ["1", "3"]}}) { id }
                        or: transfers(
                            where: {from_: {or: [{id: "1"}, {id_gt: "2"}]}}
                            orderBy: id
                            orderDirection: asc
                        ) { id }
                    }
                `, {
                    eq: [{id: 't2'}],
                    notIn: [{id: 't2'}],
                    or: [{id: 't1'}, {id: 't3'}]
                })
            })

            it('order by id of relation', function () {
                return client.test(`
                    query {
                        transfers(orderBy: from__id, orderDirection: desc_nulls_last) { id }
                    }
                `, {
                    transfers: [{id: 't3'}, {id: 't2'}, {id: 't1'}, {id: 't4'}]
                })
            })
        })
    })
})
